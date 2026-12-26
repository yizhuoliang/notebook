// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { JupyterFrontEndPlugin } from '@jupyterlab/application';
import {
  Dialog,
  IToolbarWidgetRegistry,
  showDialog,
  ToolbarButton,
} from '@jupyterlab/apputils';
import { CodeCell, MarkdownCell } from '@jupyterlab/cells';
import type { ICodeCellModel } from '@jupyterlab/cells';
import { URLExt } from '@jupyterlab/coreutils';
import type * as nbformat from '@jupyterlab/nbformat';
import {
  INotebookCellExecutor,
  type INotebookModel,
  INotebookWidgetFactory,
  type NotebookPanel,
  type NotebookWidgetFactory,
} from '@jupyterlab/notebook';
import { ServerConnection } from '@jupyterlab/services';
import {
  ITranslator,
  nullTranslator,
  type TranslationBundle,
} from '@jupyterlab/translation';
import { Widget } from '@lumino/widgets';

interface IRayBookCell {
  id: string;
  execution_count: number | null;
  outputs: nbformat.IOutput[];
  status: 'executed' | 'reused' | 'failed' | 'discarded' | 'skipped';
}

interface IRayBookResponse {
  status: 'completed' | 'failed';
  cells: IRayBookCell[];
}

interface IRayBookConfigResponse {
  registered: boolean;
  config: string | null;
  environment: {
    kind: 'conda' | 'uv' | null;
    digest: string;
  };
  source: string | null;
}

interface IPendingExecution {
  options: INotebookCellExecutor.IRunCellOptions;
  resolve: (success: boolean) => void;
}

const contexts = new WeakMap<INotebookModel, NotebookPanel['context']>();
const pending = new WeakMap<INotebookModel, IPendingExecution[]>();
const running = new WeakMap<INotebookModel, Promise<void>>();

function codeCells(notebook: INotebookModel): ICodeCellModel[] {
  return Array.from(notebook.cells).filter(
    (cell): cell is ICodeCellModel => cell.type === 'code'
  );
}

function snapshot(notebook: INotebookModel) {
  const cells = codeCells(notebook);
  return {
    code: cells.map((model) => [model.id, model.sharedModel.getSource()]),
    effects: cells.map((model) => [
      model.getMetadata('raybook'),
      model.getMetadata('tags'),
    ]),
    kernel: notebook.getMetadata('kernelspec'),
  };
}

function jsonHeaders(settings: ServerConnection.ISettings): Headers {
  const headers = new Headers(settings.init.headers);
  headers.set('Content-Type', 'application/json');
  return headers;
}

function applyOutputs(
  notebook: INotebookModel,
  response: IRayBookResponse
): void {
  const byId = new Map(codeCells(notebook).map((model) => [model.id, model]));
  const updates = response.cells.map((result) => {
    const model = byId.get(result.id);
    if (!model) {
      throw new Error('A returned cell no longer exists. Save and run again.');
    }
    return { model, result };
  });
  notebook.sharedModel.transact(() => {
    for (const { model, result } of updates) {
      model.clearExecution();
      model.outputs.fromJSON(result.outputs);
      model.executionCount = result.execution_count;
    }
  }, false);
}

async function requestEnvironment(
  path: string
): Promise<IRayBookConfigResponse> {
  const settings = ServerConnection.makeSettings();
  const response = await ServerConnection.makeRequest(
    URLExt.join(settings.baseUrl, 'raybook/api/v1/config'),
    {
      ...settings.init,
      method: 'POST',
      headers: jsonHeaders(settings),
      body: JSON.stringify({ path }),
    },
    settings
  );
  if (!response.ok) {
    throw await ServerConnection.ResponseError.create(response);
  }
  return (await response.json()) as IRayBookConfigResponse;
}

function environmentDialogBody(
  config: IRayBookConfigResponse,
  trans: TranslationBundle
): Widget {
  const node = document.createElement('div');
  node.className = 'rb-EnvironmentDialog';

  const status = document.createElement('div');
  status.className = config.registered
    ? 'rb-EnvironmentStatus rb-mod-registered'
    : 'rb-EnvironmentStatus';
  status.textContent = config.registered
    ? trans.__('Notebook environment registered')
    : trans.__('Base environment');
  node.append(status);

  const details = document.createElement('dl');
  details.className = 'rb-EnvironmentDetails';
  const fields: Array<[string, string]> = [
    [
      trans.__('Configuration'),
      config.config ?? trans.__('No sidecar discovered'),
    ],
    [
      trans.__('Provider'),
      config.environment.kind?.toUpperCase() ?? trans.__('Base'),
    ],
    [trans.__('Environment digest'), config.environment.digest],
  ];
  for (const [label, value] of fields) {
    const term = document.createElement('dt');
    term.textContent = label;
    const description = document.createElement('dd');
    description.textContent = value;
    details.append(term, description);
  }
  node.append(details);

  const sourceLabel = document.createElement('div');
  sourceLabel.className = 'rb-EnvironmentSourceLabel';
  sourceLabel.textContent = config.registered
    ? trans.__('Loaded YAML')
    : trans.__('Environment configuration');
  node.append(sourceLabel);

  const source = document.createElement('pre');
  source.className = 'rb-EnvironmentSource';
  source.textContent =
    config.source ??
    trans.__(
      'No .raybook.yaml sidecar is registered. Cell tasks use the base Ray worker environment.'
    );
  node.append(source);
  return new Widget({ node });
}

async function showEnvironment(
  panel: NotebookPanel,
  trans: TranslationBundle
): Promise<void> {
  try {
    const config = await requestEnvironment(panel.context.path);
    await showDialog({
      title: trans.__('RayBook environment'),
      body: environmentDialogBody(config, trans),
      buttons: [Dialog.okButton({ label: trans.__('Close') })],
    });
  } catch (reason) {
    const message = reason instanceof Error ? reason.message : String(reason);
    await showDialog({
      title: trans.__('Unable to load environment'),
      body: message,
      buttons: [Dialog.okButton({ label: trans.__('Close') })],
    });
  }
}

async function executeBatch(
  notebook: INotebookModel,
  items: IPendingExecution[],
  path: string | undefined,
  expected: ReturnType<typeof snapshot>
): Promise<void> {
  const context = contexts.get(notebook);
  if (!context || !path) {
    throw new Error('RayBook execution requires a saved notebook.');
  }
  function checkSnapshot(): void {
    if (
      context?.isDisposed ||
      context?.path !== path ||
      JSON.stringify(snapshot(notebook)) !== JSON.stringify(expected)
    ) {
      throw new Error('Notebook changed during execution. Save and run again.');
    }
  }

  checkSnapshot();
  await context.save();
  checkSnapshot();
  const settings = ServerConnection.makeSettings();
  const cellIds = items.map((item) => item.options.cell.model.id);
  const response = await ServerConnection.makeRequest(
    URLExt.join(settings.baseUrl, 'raybook/api/v1/execute'),
    {
      ...settings.init,
      method: 'POST',
      headers: jsonHeaders(settings),
      body: JSON.stringify({
        path,
        cell_ids: cellIds,
        code_cells: expected.code,
      }),
    },
    settings
  );
  if (!response.ok) {
    throw await ServerConnection.ResponseError.create(response);
  }

  const result = (await response.json()) as IRayBookResponse;
  checkSnapshot();
  applyOutputs(notebook, result);
  const completed = new Set(
    result.cells
      .filter(
        ({ status }) =>
          status === 'executed' ||
          status === 'reused' ||
          (status === 'skipped' && result.status === 'completed')
      )
      .map((cell) => cell.id)
  );
  for (const item of items) {
    const success = completed.has(item.options.cell.model.id);
    item.options.onCellExecuted({ cell: item.options.cell, success });
    item.resolve(success);
  }
}

function flush(notebook: INotebookModel): void {
  const items = pending.get(notebook);
  pending.delete(notebook);
  if (!items) {
    return;
  }
  // Jupyter calls runCell for a selection in one turn. Serialize separate
  // selections so a slow response cannot overwrite a later one.
  const path = contexts.get(notebook)?.path;
  const expected = snapshot(notebook);
  const previous = running.get(notebook) ?? Promise.resolve();
  const batch = previous
    .then(() => executeBatch(notebook, items, path, expected))
    .catch((reason) => {
      const trans = (items[0].options.translator ?? nullTranslator).load(
        'notebook'
      );
      void showDialog({
        title: trans.__('RayBook execution failed'),
        body: reason instanceof Error ? reason.message : String(reason),
        buttons: [Dialog.okButton()],
      });
      for (const item of items) {
        if (item.options.cell instanceof CodeCell) {
          item.options.cell.model.executionState = 'idle';
        }
        item.options.onCellExecuted({
          cell: item.options.cell,
          success: false,
        });
        item.resolve(false);
      }
    });
  running.set(notebook, batch);
}

const executor: INotebookCellExecutor = {
  runCell(options): Promise<boolean> {
    if (options.cell instanceof MarkdownCell) {
      options.cell.rendered = true;
      options.cell.inputHidden = false;
      options.onCellExecuted({ cell: options.cell, success: true });
      return Promise.resolve(true);
    }
    if (!(options.cell instanceof CodeCell)) {
      options.onCellExecuted({ cell: options.cell, success: true });
      return Promise.resolve(true);
    }

    options.onCellExecutionScheduled({ cell: options.cell });
    options.cell.model.executionState = 'running';
    return new Promise<boolean>((resolve) => {
      const items = pending.get(options.notebook);
      if (items) {
        items.push({ options, resolve });
      } else {
        pending.set(options.notebook, [{ options, resolve }]);
        queueMicrotask(() => flush(options.notebook));
      }
    });
  },
};

const executorPlugin: JupyterFrontEndPlugin<INotebookCellExecutor> = {
  id: '@jupyter-notebook/raybook-extension:cell-executor',
  description: 'Executes notebook cells through the RayBook server extension.',
  autoStart: true,
  provides: INotebookCellExecutor,
  requires: [INotebookWidgetFactory],
  activate: (
    _app,
    factory: NotebookWidgetFactory.IFactory
  ): INotebookCellExecutor => {
    factory.widgetCreated.connect((_, panel) => {
      contexts.set(panel.context.model, panel.context);
    });
    return executor;
  },
};

const environmentPlugin: JupyterFrontEndPlugin<void> = {
  id: '@jupyter-notebook/raybook-extension:environment-viewer',
  description: 'Shows the Ray runtime environment registered for a notebook.',
  autoStart: true,
  requires: [IToolbarWidgetRegistry, ITranslator],
  activate: (
    _app,
    toolbarRegistry: IToolbarWidgetRegistry,
    translator: ITranslator
  ): void => {
    const trans = translator.load('notebook');
    toolbarRegistry.addFactory<NotebookPanel>(
      'Notebook',
      'raybook-environment',
      (panel) => {
        const button = new ToolbarButton({
          label: trans.__('RayBook environment'),
          tooltip: trans.__('View the registered RayBook environment'),
          onClick: () => {
            void showEnvironment(panel, trans);
          },
        });
        return button;
      }
    );
  },
};

export default [executorPlugin, environmentPlugin];
