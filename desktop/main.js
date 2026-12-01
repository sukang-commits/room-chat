// 벌툰 채팅 포스용 프로그램
// - 직원 화면(/admin)을 창에 띄우고
// - 손님 메시지가 오면 창을 다른 프로그램(포스) 위로 강제로 올립니다
// - 확인하면 다시 보통 창으로 돌아갑니다
const { app, BrowserWindow, Tray, Menu, ipcMain, dialog, nativeImage } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');
const os = require('os');

const CONFIG_FILE = path.join(app.getPath('userData'), 'config.json');
let config = { url: '', password: '', bounds: null };
try { config = Object.assign(config, JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))); } catch (e) {}
function saveConfig() { fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true }); fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2)); }

// 서버 주소 바로잡기: 앞뒤 공백·http(s) 빠짐·끝의 /admin·손님 QR 주소(/r/코드)·슬래시를 자동으로 정리
// (설정 파일은 프로그램을 지웠다 다시 깔아도 남아 있어서, 잘못 넣은 주소도 여기서 고쳐 줌)
function normalizeUrl(u) {
  let s = String(u || '').trim().replace(/\s+/g, '');
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s.replace(/^\/+/, '');
  s = s.replace(/[?#].*$/, '').replace(/\/+$/, '');
  s = s.replace(/\/admin(\/.*)?$/i, '').replace(/\/r\/[^/]+$/i, '');
  return s.replace(/\/+$/, '');
}
{ const fixed = normalizeUrl(config.url); if (fixed !== config.url) { config.url = fixed; try { saveConfig(); } catch (e) {} } }

let win = null, tray = null, settingsWin = null, quitting = false;

// 중복 실행 방지 (두 번 켜면 기존 창을 앞으로)
if (!app.requestSingleInstanceLock()) { app.quit(); }
app.on('second-instance', () => { if (win) { win.show(); win.focus(); } });

// 직원 화면 Basic 인증 자동 처리. 비밀번호가 틀려 다시 물으면 더 보내지 않고 안내 화면을 띄움
// (계속 보내면 서버가 그 PC를 10분 동안 막음)
let authTries = 0;
app.on('login', (event, webContents, details, authInfo, callback) => {
  event.preventDefault();
  if (config.password && authTries < 1) { authTries++; callback('staff', config.password); }
  else callback();   // 취소 -> 401 -> "비밀번호가 맞지 않습니다" 화면
});

function adminUrl() { return config.url.replace(/\/+$/, '') + '/admin'; }
function loadAdmin() { authTries = 0; if (win) win.loadURL(adminUrl()); }

// 연결이 안 될 때 보여 주는 안내 화면: 무엇이 문제인지 + [설정 열기] [다시 시도], 필요하면 자동으로 다시 연결
const escHtml = (t) => String(t == null ? '' : t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function showProblem(title, lines, autoRetrySec) {
  if (!win) return;
  const btn = 'font-size:17px;font-weight:700;padding:12px 22px;border-radius:10px;cursor:pointer;';
  const retry = autoRetrySec ? `<p style="color:#6b7280;font-size:14px;margin-top:18px">${autoRetrySec >= 60 ? Math.round(autoRetrySec / 60) + '분' : autoRetrySec + '초'} 뒤에 자동으로 다시 연결합니다…</p><script>setTimeout(function(){location.href=${JSON.stringify(adminUrl())}},${autoRetrySec * 1000})</script>` : '';
  win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html><meta charset="utf-8"><title>벌툰 채팅</title>
    <body style="font-family:'Malgun Gothic','Apple SD Gothic Neo',sans-serif;margin:0;padding:40px 24px;text-align:center;color:#15171f;background:#f4f5f9">
    <div style="font-size:46px">⚠️</div>
    <h2 style="margin:10px 0 16px;font-size:22px">${escHtml(title)}</h2>
    ${lines.map((l) => `<p style="margin:6px 0;line-height:1.6;font-size:15px;word-break:keep-all">${escHtml(l)}</p>`).join('')}
    <p style="margin:16px 0 0;color:#6b7280;font-size:13px;word-break:break-all">지금 서버 주소: ${escHtml(config.url) || '(비어 있음)'}</p>
    <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;margin-top:22px">
      <button onclick="if(window.bultoonDesktop&&window.bultoonDesktop.openSettings){window.bultoonDesktop.openSettings()}else{location.href='bultoon://settings'}" style="${btn}border:0;background:#2563eb;color:#fff">설정 열기</button>
      <button onclick="location.href=${escHtml(JSON.stringify(adminUrl()))}" style="${btn}border:1px solid #d1d5db;background:#fff;color:#15171f">다시 시도</button>
    </div>${retry}</body>`));
}

function createWindow() {
  // 카카오톡 PC 정도의 세로로 긴 창. 마지막 크기/위치를 기억
  const b = config.bounds || {};
  win = new BrowserWindow({
    width: b.width || 420, height: b.height || 720, x: b.x, y: b.y, minWidth: 360, minHeight: 560,
    title: '벌툰 채팅',
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  loadAdmin();
  // 닫기 버튼 = 트레이로 숨김 (프로그램은 계속 실행되어 알림을 받음)
  win.on('close', (e) => { if (!quitting) { e.preventDefault(); win.hide(); } });
  const remember = () => { if (win && !win.isMinimized()) { config.bounds = win.getBounds(); saveConfig(); } };
  win.on('resize', remember); win.on('move', remember);
  // 인터넷이 아직 안 붙었거나(재부팅 직후 등) 주소가 틀려 연결 자체가 안 될 때: 안내 + 15초마다 자동 재시도
  win.webContents.on('did-fail-load', (e, code, desc, url, isMainFrame) => {
    if (code === -3 || isMainFrame === false || String(url || '').startsWith('data:')) return; // 사용자가 중단한 로드·작은 파일 실패는 무시
    showProblem('서버에 연결할 수 없습니다', ['인터넷 연결을 확인해 주세요.', '주소를 잘못 넣었다면 설정에서 고쳐 주세요.', `(${desc} ${code})`], 15);
  });
  // 연결은 됐는데 서버가 거절할 때: 비밀번호·주소·잠금·서버 점검을 구분해서 안내
  win.webContents.on('did-navigate', (e, url, code) => {
    if (String(url).startsWith('data:')) return;
    if (code && code < 400) { authTries = 0; return; }
    if (code === 401) showProblem('비밀번호가 맞지 않습니다', ['설정에서 직원 비밀번호를 다시 넣어 주세요.', '본사에서 받은 매장 비밀번호입니다.']);
    else if (code === 404) showProblem('매장 주소가 맞지 않습니다', ['설정에서 서버 주소를 확인해 주세요.', '본사에서 받은 직원 주소를 그대로 붙여 넣으면 됩니다.']);
    else if (code === 429) showProblem('비밀번호를 여러 번 틀려 잠시 막혔습니다', ['10분 뒤에 자동으로 다시 시도합니다.', '그 전에 설정에서 비밀번호를 확인해 주세요.'], 600);
    else if (code >= 500) showProblem('서버가 잠시 응답하지 않습니다', ['업데이트 중이면 1~2분 안에 돌아옵니다.'], 15);
  });
  // 안내 화면의 [설정 열기] (예전 방식 링크도 처리)
  win.webContents.on('will-navigate', (e, url) => { if (String(url).startsWith('bultoon://')) { e.preventDefault(); openSettings(); } });
}

// ---------- 맨 위로 올리기 / 내리기 ----------
// 알림을 확인하기 전에는 최소화하거나 숨겨도 몇 초 뒤 다시 올라옵니다
let alertActive = false, reRaiseTimer = null;
const RE_RAISE_MS = 4000;
function startReRaise() {
  alertActive = true;
  clearInterval(reRaiseTimer);
  reRaiseTimer = setInterval(() => {
    if (!alertActive || !win) return;
    if (win.isMinimized() || !win.isVisible() || !win.isAlwaysOnTop()) bringToFront();
  }, RE_RAISE_MS);
}
function stopReRaise() { alertActive = false; clearInterval(reRaiseTimer); reRaiseTimer = null; }
function bringToFront() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.setAlwaysOnTop(true, 'screen-saver');   // 전체화면 포스 프로그램보다 위
  win.moveTop();
  win.focus();
  win.flashFrame(true);                        // 작업표시줄 깜빡임
  if (process.platform === 'win32') { app.focus({ steal: true }); }
}
function backToNormal() {
  if (!win) return;
  win.setAlwaysOnTop(false);
  win.flashFrame(false);
}
let lastAlertAt = 0;
ipcMain.on('bultoon:alert', () => { lastAlertAt = Date.now(); bringToFront(); startReRaise(); });
ipcMain.on('bultoon:ack', () => { stopReRaise(); backToNormal(); });
ipcMain.on('bultoon:quit', () => { quitting = true; app.quit(); });
ipcMain.on('bultoon:settings', () => openSettings());
ipcMain.handle('app:version', () => app.getVersion());
// 본사 화면에 보이는 이 PC 이름: 설정에서 정한 이름, 없으면 윈도우 컴퓨터 이름
const pcName = () => String(config.pcName || os.hostname() || '').trim().slice(0, 30);
ipcMain.handle('app:info', () => ({ version: app.getVersion(), pcName: pcName() }));

// ---------- 자동 업데이트 ----------
// 켜지고 1분 뒤, 그다음 2시간마다 깃허브에 새 버전이 있는지 확인 -> 있으면 뒤에서 받아 두고
// 빨간 알림이 없을 때(최근 2분 동안 알림 없음) 조용히 설치하고 다시 켬. 매장에서는 할 일 없음
let updateReady = false;
const updLog = (...a) => fs.appendFile(path.join(app.getPath('userData'), 'update.log'), new Date().toISOString() + ' ' + a.map(String).join(' ') + '\n', () => {});
function installWhenQuiet() {
  if (!updateReady) return;
  if (alertActive || Date.now() - lastAlertAt < 2 * 60 * 1000) { setTimeout(installWhenQuiet, 60 * 1000); return; }
  updLog('설치하고 다시 켭니다');
  quitting = true;
  autoUpdater.quitAndInstall(true, true);   // 조용히 설치 + 설치 뒤 다시 실행
}
function checkUpdate() { if (app.isPackaged) autoUpdater.checkForUpdates().catch((e) => updLog('확인 실패', e && e.message)); }
function setupAutoUpdate() {
  if (!app.isPackaged) return;   // 개발 중(설치 안 한 상태)에는 끔
  autoUpdater.logger = { info: (m) => updLog(m), warn: (m) => updLog('주의', m), error: (m) => updLog('오류', m), debug: () => {} };
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('update-available', (i) => updLog('새 버전 발견', i && i.version));
  autoUpdater.on('update-downloaded', (i) => { updLog('받기 완료', i && i.version); updateReady = true; installWhenQuiet(); });
  autoUpdater.on('error', (e) => updLog('오류', e && e.message));
  setTimeout(checkUpdate, 60 * 1000);
  setInterval(checkUpdate, 2 * 60 * 60 * 1000);
}

// ---------- 설정 창 ----------
function openSettings() {
  if (settingsWin) { settingsWin.focus(); return; }
  settingsWin = new BrowserWindow({ width: 480, height: 580, title: '벌툰 채팅 설정', resizable: false, autoHideMenuBar: true, parent: win || undefined,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true } });
  settingsWin.loadFile('settings.html');
  settingsWin.on('closed', () => { settingsWin = null; });
}
ipcMain.handle('settings:get', () => ({ ...config, pcName: config.pcName || '', hostname: os.hostname() }));
ipcMain.handle('settings:save', (e, data) => {
  config.url = normalizeUrl(data.url);
  config.password = String(data.password || '').trim();
  config.pcName = String(data.pcName || '').trim().slice(0, 30);
  saveConfig();
  if (!win) createWindow(); else { loadAdmin(); win.show(); }
  if (settingsWin) settingsWin.close();
  return true;
});

// ---------- 트레이 ----------
function createTray() {
  tray = new Tray(nativeImage.createFromPath(path.join(__dirname, 'icon.png')).resize({ width: 16, height: 16 }));
  tray.setToolTip('벌툰 채팅 ' + app.getVersion());
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '열기', click: () => { if (win) { win.show(); win.focus(); } } },
    { label: '설정 (서버 주소/비밀번호)', click: openSettings },
    { label: '알림 테스트 (맨 위로 올리기)', click: () => { if (win) win.webContents.executeJavaScript("document.getElementById('testBtn').click()").catch(() => {}); } },
    { label: '화면 새로고침', click: () => loadAdmin() },
    { label: `업데이트 확인 (지금 ${app.getVersion()})`, click: () => checkUpdate() },
    { type: 'separator' },
    { label: '종료', click: () => { quitting = true; app.quit(); } },
  ]));
  tray.on('double-click', () => { if (win) { win.show(); win.focus(); } });
}

app.whenReady().then(() => {
  createTray();
  setupAutoUpdate();
  // 윈도우 로그인 시 자동 실행
  if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: true });
  if (!config.url) openSettings(); else createWindow();
});
app.on('window-all-closed', () => {}); // 트레이에 남아 있어야 하므로 종료하지 않음
app.on('before-quit', () => { quitting = true; });
