// Preserves user's navigation context & scroll positions across bottom-tab switches within the session

export interface FilesTabContext {
  browseRootId: string;
  relPath: string;
  dlSearch: string;
  dlFilter: 'all' | 'self' | 'peer';
}

export interface TasksTabContext {
  view: 'daily' | 'weekly';
  selectedDate: string | null;
}

export interface AssistantTabContext {
  draft: string;
}

const state: {
  files: FilesTabContext;
  tasks: TasksTabContext;
  assistant: AssistantTabContext;
  scrollPositions: Record<string, number>;
} = {
  files: {
    browseRootId: '',
    relPath: '',
    dlSearch: '',
    dlFilter: 'all',
  },
  tasks: {
    view: 'daily',
    selectedDate: null,
  },
  assistant: {
    draft: '',
  },
  scrollPositions: {},
};

export const navContextStore = {
  getFiles: (): FilesTabContext => state.files,
  patchFiles: (patch: Partial<FilesTabContext>) => {
    state.files = { ...state.files, ...patch };
  },
  getTasks: (): TasksTabContext => state.tasks,
  patchTasks: (patch: Partial<TasksTabContext>) => {
    state.tasks = { ...state.tasks, ...patch };
  },
  getAssistant: (): AssistantTabContext => state.assistant,
  patchAssistant: (patch: Partial<AssistantTabContext>) => {
    state.assistant = { ...state.assistant, ...patch };
  },
  getScrollY: (path: string): number => state.scrollPositions[path] ?? 0,
  setScrollY: (path: string, y: number) => {
    state.scrollPositions[path] = Math.max(0, y);
  },
};
