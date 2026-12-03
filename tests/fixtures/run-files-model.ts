import { initialTree } from "../../app/file-tree-state";
import type { RunFilesModel } from "../../app/use-run-files";

const noop = () => {};

// The model of the Files panel as a render test needs it: a tree that has not loaded, no sheet, and
// every action doing nothing. A test overrides what it looks at.
export const runFilesModel = (extra: Partial<RunFilesModel> = {}): RunFilesModel =>
  ({
    tree: initialTree,
    sheet: null,
    form: null,
    confirming: null,
    notice: null,
    working: false,
    refreshing: false,
    begin: noop,
    loadFolder: noop,
    pick: noop,
    refresh: noop,
    save: noop,
    beginNaming: noop,
    submitName: noop,
    confirmDelete: noop,
    cancelChange: noop,
    askDelete: noop,
    edit: noop,
    stopEdit: noop,
    editTo: noop,
    close: noop,
    ...extra,
  }) as RunFilesModel;
