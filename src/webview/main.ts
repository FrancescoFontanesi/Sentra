// Webview ES module bootstrap mounting persistent SidebarView or DashboardView (zero full DOM rebuilds on update).

import type {
  DashboardViewModel,
  HostToWebviewMessage,
  SidebarViewModel,
  UiSurface,
  WebviewToHostMessage,
} from '../ui/protocol.js';
import { el } from './components.js';
import { DashboardView } from './dashboard.js';
import { SidebarView } from './sidebar.js';

interface VsCodeWebviewApi {
  postMessage(message: WebviewToHostMessage): void;
}

declare function acquireVsCodeApi(): VsCodeWebviewApi;

const vscode = acquireVsCodeApi();
const root = document.getElementById('root')!;
const surface: UiSurface = root.dataset.surface === 'dashboard' ? 'dashboard' : 'sidebar';

const post = (msg: WebviewToHostMessage): void => {
  vscode.postMessage(msg);
};

let sidebarView: SidebarView | undefined;
let dashboardView: DashboardView | undefined;
let latestDashboard: DashboardViewModel | undefined;

// Initial neutral loading shell before the first host snapshot arrives.
const boot = el('main', surface === 'sidebar' ? 'shell shell--sidebar' : 'shell shell--dashboard');
boot.append(el('span', 't-label', 'SENTRA · INITIALIZING TELEMETRY SURFACE...'));
root.replaceChildren(boot);

window.addEventListener('message', (event: MessageEvent<HostToWebviewMessage>) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'sidebarState' && surface === 'sidebar') {
    const vm = msg.payload as SidebarViewModel;
    // Wait for the first real snapshot before mounting so the sidebar never flashes an empty
    // placeholder view and snaps to live data once the initial observatory refresh completes.
    if (!sidebarView && (vm.initializing || vm.identity?.status === 'initializing')) return;
    if (!sidebarView) sidebarView = new SidebarView(root, post);
    sidebarView.update(vm);
  } else if (msg.type === 'dashboardState' && surface === 'dashboard') {
    latestDashboard = msg.payload;
    if (!dashboardView && (latestDashboard.initializing || latestDashboard.identity?.status === 'initializing')) return;
    if (!dashboardView) dashboardView = new DashboardView(root, post);
    dashboardView.update(latestDashboard);
  }
});

post({ type: 'ready', surface });
