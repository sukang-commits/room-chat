// 벌툰 채팅 - 방별 QR 채팅앱 - 손님(방) <-> 직원(관리자) 실시간 채팅 서버
// 매장 여러 개를 한 서버에서 운영합니다. 매장마다 대화·통계·설정·사진·QR 비밀코드·비밀번호가 따로 저장됩니다.
//   기본 매장(main): /admin, /r/<코드>              (환경변수 ADMIN_PASSWORD·ROOM_COUNT 로 설정)
//   추가 매장      : /s/<매장아이디>/admin, /s/<매장아이디>/r/<코드>   (/hq 본사 페이지에서 추가)
const path = require('path');
const fs = require('fs');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const QRCode = require('qrcode');
const crypto = require('crypto');

// ---------- 설정 (환경변수로 변경 가능) ----------
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '1234';          // 기본 매장 직원 비밀번호
// 본사 비밀번호: /hq 와 모든 매장 화면에 통함. 매장 비밀번호와 같으면 매장 직원이 본사에 들어올 수 있으므로 반드시 다른 값으로 따로 설정
const MASTER_PASSWORD = (process.env.MASTER_PASSWORD && process.env.MASTER_PASSWORD !== process.env.ADMIN_PASSWORD) ? process.env.MASTER_PASSWORD : '';
const ROOM_COUNT = parseInt(process.env.ROOM_COUNT || '40', 10);      // 기본 매장 방 개수 (1번방 ~ N번방)
const ROOM_NAMES = process.env.ROOM_NAMES                              // 기본 매장 방 이름 직접 지정 시: "101호,102호,201호"
  ? process.env.ROOM_NAMES.split(',').map((s) => s.trim()).filter(Boolean)
  : null;
const BASE_URL = process.env.BASE_URL || '';                           // QR에 들어갈 주소 (예: https://chat.mycamp.com)
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');  // 영구 디스크 경로
const STORES_FILE = path.join(DATA_DIR, 'stores.json');                // 추가 매장 목록
const KST_OFFSET = 9 * 3600000;
const BUILD_ID = (process.env.RENDER_GIT_COMMIT || '').slice(0, 10) || String(Date.now());   // 배포 버전. 바뀌면 열려 있는 화면이 스스로 새로고침

// ---------- 채팅방 대화 자동 정리 ----------
// 채팅방(손님·직원 화면)에 보이는 대화는 이 시간이 지나면 지움. 대화 기록·통계(stats.jsonl)는 지우지 않음
const CHAT_KEEP_MS = Math.max(0.001, parseFloat(process.env.CHAT_KEEP_HOURS || '24')) * 3600000;
const PRUNE_TICK = parseInt(process.env.PRUNE_TICK_MS || String(5 * 60000), 10);

// ---------- 포스(직원 화면) 접속 상태 ----------
// 매장마다 직원 화면이 몇 개 켜져 있는지 셈. 매장 정보를 다시 읽어도(본사에서 이름 변경 등) 유지되게 매장 밖에 둠
const OFFLINE_GRACE = parseInt(process.env.OFFLINE_GRACE_MS || '60000', 10);   // 꺼지고 이만큼 지나야 '꺼짐' (재시작·잠깐 끊김은 무시)
const PRESENCE_TICK = parseInt(process.env.PRESENCE_TICK_MS || '10000', 10);
const SERVER_START = Date.now();
const PRESENCE_FILE = path.join(DATA_DIR, 'presence.json');
const staffConn = {};       // 매장 아이디 -> 연결된 직원 화면 수
const staffClients = {};    // 매장 아이디 -> { 소켓 아이디: { kind: 'desktop'|'browser', version, name, device } } (본사에서 PC별 확인용)
const presenceShown = {};   // 매장 아이디 -> 손님 화면에 마지막으로 알린 상태
let presenceSeen = {};      // 매장 아이디 -> 직원 화면이 마지막으로 켜져 있던 시각 (재시작해도 남게 파일로 저장)
try { presenceSeen = JSON.parse(fs.readFileSync(PRESENCE_FILE, 'utf8')) || {}; } catch (e) {}
const savePresence = () => { try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(PRESENCE_FILE, JSON.stringify(presenceSeen)); } catch (e) {} };

// "감사합니다", "네", "ㅇㅋ", 👍 같은 인사·대답은 답장이 필요 없는 메시지로 봄 (답장 대기·응답 시간 계산에서 뺌)
const THANKS_RE = /^(?:감사(?:합니다|해요|드려요|드립니다)?|고마(?:워요|워|웡|와요|습니다)|넵|네|넹|예|ㅇㅋ|ㅇㅇ|ok|okay|오케이|오키|알겠(?:어요|습니다)|알았어요|확인(?:했어요|했습니다)?|좋아요|ㄱㅅ|thanks?|thx|땡큐|수고(?:하세요|하셨어요|많으세요)?)+$/i;
function isThanks(text) {
  const raw = String(text || '');
  const a = raw.replace(/[\s~!.,…^·]+/g, '').replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\uFE0F\u200D]/gu, '');
  if (!a) return !/[?？]/.test(raw);   // 이모지만(👍🙏) -> 인사, 물음표만 -> 답장 필요
  return THANKS_RE.test(a) || THANKS_RE.test(a.replace(/[ㅎㅋ]+$/, ''));
}

const DEFAULT_SETTINGS = {
  guestButtons: [
    { id: 'cold', label: '추워요 🥶', kind: 'request', on: false, reply: '', image: '', keywords: ['추워', '춥', '에어컨 꺼', '난방'], suggest: ['너무 추워요', '에어컨 꺼주세요', '난방 올려주세요'] },
    { id: 'hot', label: '더워요 🥵', kind: 'request', on: false, reply: '', image: '', keywords: ['더워', '덥', '에어컨 켜'], suggest: ['너무 더워요', '에어컨 켜주세요'] },
    { id: 'noise', label: '시끄러워요 🔇', kind: 'request', on: false, reply: '', image: '', keywords: ['시끄', '소음', '옆방'], suggest: ['옆방이 시끄러워요', '소리가 너무 커요'] },
    { id: 'ott', label: 'OTT 어떻게 해요? 📺', kind: 'faq', on: false, reply: '리모컨 사용 순서를 여기에 적어 주세요.\n1. \n2. \n3. \n그래도 안 되면 직원이 바로 가겠습니다.', image: '', keywords: ['ott', '넷플', '유튜브', '리모컨', '티비', 'tv', '빔프'], suggest: ['넷플릭스 어떻게 틀어요', '유튜브 어떻게 봐요', 'OTT 로그인이 안 돼요', '리모컨 어떻게 써요'] },
    { id: 'adult', label: '성인인증 비밀번호가 뭐예요? 🔑', kind: 'faq', on: false, reply: '성인인증 비밀번호: (여기에 입력)\n입력해도 안 되면 직원이 바로 가겠습니다.', image: '', keywords: ['성인', '인증', '성인인증', '19금'], suggest: ['성인인증 비밀번호 뭐예요', '19금 비밀번호 알려주세요'] },
    { id: 'wifi', label: '와이파이가 안돼요', kind: 'faq', on: false, reply: '와이파이 이름: (여기에 입력)\n비밀번호: (여기에 입력)\n연결이 계속 안 되면 직원이 바로 가겠습니다.', image: '', keywords: ['와이파이', 'wifi', '비밀번호', '비번', '인터넷'], suggest: ['와이파이 비번 뭐예요', '와이파이 비밀번호 알려주세요', '인터넷이 안 돼요'] },
  ],
  staffReplies: ['에어컨 온도 올려드릴게요', '에어컨 온도 낮춰드릴게요', '시끄러운 방 알려주시면 주의 드릴게요', 'OTT 어떤 게 안되실까요?', '바로 가겠습니다', '카운터로 와주세요'],
  // 손님 채팅 맨 위에 항상 보이는 안내 카드 (리뷰 이벤트 등)
  event: { on: false, folded: true, title: '🍧 구슬아이스크림 공짜!', text: '네이버 리뷰 작성하고 카운터로 오시면 드립니다.', link: '', linkLabel: '네이버 리뷰 쓰러 가기', image: '' },
  // 카카오톡 채널 안내 (불만·건의는 점장에게) + 장난 주의 문구
  kakao: { on: false, compact: false, title: '직접 말씀하기 어려운 불만이 있다면', text: '카카오톡으로 남겨 주시면 점장이 직접 확인하고 연락드립니다. 매장에서 바로 말하기 어려운 내용도 괜찮습니다.', linkLabel: '불만·건의 남기기 (카카오톡)', link: '' },
  warning: { on: false, text: '허위·장난 요청은 업무방해로 신고될 수 있습니다. 모든 메시지는 접속 기록과 함께 보관됩니다.' },
  migrations: ['adult-pin', 'kinds', 'suggest'],   // 기본값에는 이미 들어 있으므로 다시 끼워 넣지 않음
};

const STORE_ID_RE = /^[a-z0-9][a-z0-9-]{1,19}$/;
const RESERVED_IDS = new Set(['main', 'admin', 'hq', 'api', 'r', 's', 'uploads', 'socket.io']);
function makeRooms(count, names) {
  return names && names.length
    ? names.map((name, i) => ({ id: String(i + 1), name }))
    : Array.from({ length: Math.max(1, Math.min(500, count || 1)) }, (_, i) => ({ id: String(i + 1), name: `${i + 1}번방` }));
}

// =====================================================================
// 매장 하나: 방 목록 + 대화 + 통계 로그 + 설정 + 비밀 코드. 파일은 매장 폴더에 저장
// =====================================================================
function createStore(id, cfg) {
  const isMain = id === 'main';
  const dir = isMain ? DATA_DIR : path.join(DATA_DIR, 'stores', id);     // 기본 매장은 예전 그대로 data/ 바로 아래
  const uploadDir = path.join(dir, 'uploads');
  const uploadUrl = isMain ? '/uploads/' : `/uploads/${id}/`;
  const key = isMain ? 'main' : cfg.key;                                   // 주소에 들어가는 무작위 코드 (매장 아이디는 주소에 안 씀)
  const urlBase = isMain ? '' : `/s/${key}`;                               // 페이지·API 주소 앞에 붙는 부분
  fs.mkdirSync(dir, { recursive: true });

  const S = { id, key, isMain, dir, uploadDir, uploadUrl, urlBase, name: cfg.name || (isMain ? '벌툰' : id), password: cfg.password || '' };
  S.rooms = makeRooms(cfg.roomCount, cfg.roomNames);
  // 읽음 표시·답장 대기·포스 꺼짐 안내: 본사에서 매장별로 켬 (처음엔 기본 매장=상동점만 켜짐)
  S.readWait = cfg.readWait !== undefined ? !!cfg.readWait : isMain;
  S.roomById = Object.fromEntries(S.rooms.map((r) => [r.id, r]));

  // ---------- 방 비밀 코드 (QR 주소 /r/1-a8f3k2c1 의 뒷부분). 바뀌면 인쇄한 QR이 전부 무효 ----------
  const SECRET_FILE = path.join(dir, 'secret.txt');
  let secret = isMain ? (process.env.ROOM_SECRET || '') : '';
  if (!secret) {
    try { secret = fs.readFileSync(SECRET_FILE, 'utf8').trim(); } catch (e) {}
    if (!secret) { secret = crypto.randomBytes(24).toString('base64url'); fs.writeFileSync(SECRET_FILE, secret); }
  }
  S.roomToken = (roomId) => crypto.createHmac('sha256', secret).update(String(roomId)).digest('base64url').slice(0, 8).toLowerCase();
  S.roomSlug = (roomId) => `${roomId}-${S.roomToken(roomId)}`;
  S.parseSlug = (slug) => {                 // "1-a8f3k2c1" -> "1" (코드가 틀리면 null)
    const m = /^(\d+)-([a-z0-9_-]{8})$/.exec(String(slug || ''));
    if (!m || !S.roomById[m[1]]) return null;
    const expected = S.roomToken(m[1]);
    return expected.length === m[2].length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(m[2])) ? m[1] : null;
  };
  S.guestUrl = (base, roomId) => `${base}${urlBase}/r/${S.roomSlug(roomId)}`;

  // ---------- 대화 저장 (messages.json) ----------
  const DATA_FILE = path.join(dir, 'messages.json');
  S.data = { messages: {}, lastRead: {}, dismissed: {} };   // dismissed: 방별 '처리 완료' 누른 시각
  try { if (fs.existsSync(DATA_FILE)) S.data = Object.assign(S.data, JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))); } catch (e) { console.error(`[${id}] 저장 파일을 읽지 못했습니다. 새로 시작합니다.`, e.message); }
  let saveTimer = null;
  S.save = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(DATA_FILE, JSON.stringify(S.data)); }, 300); };
  S.history = (roomId) => S.data.messages[roomId] || [];
  // 채팅방 대화 중 cutoff 보다 오래된 것 지우기 (통계·대화 기록 파일은 그대로). 바뀐 방 목록을 돌려줌
  S.pruneOld = (cutoff) => {
    const changed = [];
    for (const [roomId, list] of Object.entries(S.data.messages)) {
      if (!list.length || list[0].at >= cutoff) continue;   // 시간 순서로 쌓이므로 맨 앞만 보면 됨
      S.data.messages[roomId] = list.filter((m) => m.at >= cutoff);
      changed.push(roomId);
    }
    if (changed.length) S.save();
    return changed;
  };

  // ---------- 통계용 기록 (stats.jsonl): 대화를 비워도 남음 ----------
  const STATS_FILE = path.join(dir, 'stats.jsonl');
  S.statsLog = [];
  try { S.statsLog = fs.readFileSync(STATS_FILE, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch (e) {}
  S.logStat = (msg) => {
    const row = { room: msg.room, from: msg.from, text: msg.text, at: msg.at };
    if (msg.image) row.image = msg.image;
    if (msg.auto) row.auto = true;   // 자동 답변으로 처리된 손님 메시지
    S.statsLog.push(row);
    fs.appendFile(STATS_FILE, JSON.stringify(row) + '\n', () => {});
  };
  S.addMessage = (roomId, from, text, extra) => {
    const msg = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), room: roomId, from, text, at: Date.now(), ...(extra || {}) };
    S.logStat(msg);
    if (!S.data.messages[roomId]) S.data.messages[roomId] = [];
    S.data.messages[roomId].push(msg);
    if (S.data.messages[roomId].length > 500) S.data.messages[roomId] = S.data.messages[roomId].slice(-500);
    S.save();
    return msg;
  };
  S.roomSummary = (roomId) => {
    const msgs = S.history(roomId);
    const last = [...msgs].reverse().find((m) => m.from !== 'auto') || null;
    const lastRead = S.data.lastRead[roomId] || 0;
    const unread = msgs.filter((m) => m.from === 'guest' && !m.auto && m.at > lastRead).length;   // 자동 답변으로 처리된 건 안 읽음에서 제외
    // 답장 대기: 마지막 직원 답장(또는 '처리 완료') 뒤에 온 손님 메시지 중, 자동 답변·인사말이 아닌 첫 메시지 시각
    const handledAt = (S.data.dismissed || {})[roomId] || 0;
    let waitingSince = null, waitText = '', lastWait = null, lastReplyAt = 0;
    for (const m of msgs) {
      if (m.from === 'staff') { if (waitingSince) lastWait = m.at - waitingSince; waitingSince = null; waitText = ''; lastReplyAt = m.at; }
      else if (m.from === 'guest' && !m.auto && !isThanks(m.text) && m.at > handledAt) { if (!waitingSince) waitingSince = m.at; waitText = m.text; }
    }
    return { ...S.roomById[roomId], last, unread, waitingSince, waitText, lastWait, lastReplyAt, handledAt };
  };
  // 포스 접속 상태
  S.staffConnected = () => (staffConn[id] || 0) > 0;
  S.lastSeen = () => (S.staffConnected() ? Date.now() : presenceSeen[id] || 0);
  S.staffOnline = () => S.staffConnected() || Date.now() - (presenceSeen[id] || 0) < OFFLINE_GRACE || Date.now() - SERVER_START < OFFLINE_GRACE;
  S.allSummaries = () => S.rooms.map((r) => S.roomSummary(r.id));
  S.reset = () => {
    S.data = { messages: {}, lastRead: {}, dismissed: {} }; S.save();
    S.statsLog = []; try { fs.writeFileSync(STATS_FILE, ''); } catch (e) {}
  };

  // ---------- 설정: 손님 빠른 버튼 + 자동 답변 + 리뷰 안내 + 직원 빠른 답장 (settings.json) ----------
  const SETTINGS_FILE = path.join(dir, 'settings.json');
  S.settings = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  let hadSaved = false;
  try { Object.assign(S.settings, JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))); hadSaved = true; } catch (e) {}
  S.saveSettings = () => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(SETTINGS_FILE, JSON.stringify(S.settings, null, 2)); };
  // 나중에 추가된 기본 버튼을 기존 저장 설정에 한 번만 끼워 넣음 (사용자가 지우면 다시 생기지 않음)
  S.settings.migrations = Array.isArray(S.settings.migrations) ? S.settings.migrations : [];
  if (hadSaved && !S.settings.migrations.includes('adult-pin')) {
    if (!S.settings.guestButtons.some((b) => b.id === 'adult' || /성인/.test(String(b.label)))) {
      const btn = DEFAULT_SETTINGS.guestButtons.find((b) => b.id === 'adult');
      const after = S.settings.guestButtons.findIndex((b) => b.id === 'ott');
      S.settings.guestButtons.splice(after >= 0 ? after + 1 : S.settings.guestButtons.length, 0, JSON.parse(JSON.stringify(btn)));
    }
    S.settings.migrations.push('adult-pin');
    S.saveSettings();
  }
  if (hadSaved && !S.settings.migrations.includes('kinds')) {
    const faqIds = ['ott', 'adult', 'wifi'];
    S.settings.guestButtons.forEach((b) => { if (!b.kind) b.kind = faqIds.includes(b.id) || /와이파이|ott|성인|인증|wifi/i.test(String(b.label)) ? 'faq' : 'request'; });
    S.settings.migrations.push('kinds');
    S.saveSettings();
  }
  if (hadSaved && !S.settings.migrations.includes('suggest')) {
    S.settings.guestButtons.forEach((b) => {
      if (Array.isArray(b.suggest)) return;
      const d = DEFAULT_SETTINGS.guestButtons.find((x) => x.id === b.id);
      b.suggest = d ? d.suggest.slice() : [];
      if (d && !(b.keywords || []).length) b.keywords = d.keywords.slice();   // 요청 버튼에 키워드가 비어 있으면 기본 키워드도
    });
    S.settings.migrations.push('suggest');
    S.saveSettings();
  }
  // 방에 맞는 답(방 묶음 우선) 찾기
  S.answerFor = (b, roomId) => {
    const v = (b.variants || []).find((x) => (x.roomIds || []).includes(String(roomId)));
    return { text: String((v && v.reply) || b.reply || '').trim(), image: (v && v.image) || b.image || '' };
  };
  // 손님 화면용: 요청 버튼(채팅 탭) + 질문(안내 탭) 목록.
  // 질문은 켜져 있고 답이 있을 때만 안내 탭에 들어가고, 아니면 예전처럼 채팅 탭에서 직원에게 묻는 버튼이 됨
  S.guestMenu = (roomId) => {
    const requests = [], faq = [];
    for (const b of S.settings.guestButtons || []) {
      const a = (b.kind || 'request') === 'faq' && b.on ? S.answerFor(b, roomId) : null;
      const hint = { keywords: b.keywords || [], suggest: b.suggest || [] };   // 채팅 입력 자동완성용
      if (a && a.text) faq.push({ id: b.id, label: b.label, text: a.text, image: a.image, ...hint });
      else requests.push({ id: b.id, label: b.label, ...hint });
    }
    return { requests, faq };
  };
  // "1-10, 15, 22" 같은 방 범위 문자열 -> 방 id 배열 (없는 방은 무시)
  S.parseRoomSpec = (spec) => {
    const ids = new Set();
    String(spec || '').split(/[,\s]+/).filter(Boolean).forEach((tok) => {
      const m = /^(\d+)(?:-(\d+))?$/.exec(tok);
      if (!m) return;
      const a = parseInt(m[1], 10), b = m[2] ? parseInt(m[2], 10) : a;
      for (let i = Math.min(a, b); i <= Math.max(a, b) && i <= 500; i++) if (S.roomById[String(i)]) ids.add(String(i));
    });
    return [...ids].sort((x, y) => Number(x) - Number(y));
  };
  // 손님 메시지에 맞는 자동 답변 찾기: 버튼 id → 버튼 문구 그대로 → 키워드(많이 맞는 버튼 우선). 방별 변형이 있으면 그 방 것을 우선
  S.findAutoReply = (text, quickId, roomId) => {
    const t = String(text || '').trim().toLowerCase();
    const list = S.settings.guestButtons || [];
    let b = quickId ? list.find((x) => x.id === quickId) : null;
    if (!b) b = list.find((x) => String(x.label).trim().toLowerCase() === t);
    if (!b) {
      let best = null, bestScore = 0, bestLen = 0;
      for (const x of list) {
        const hits = (x.keywords || []).filter((k) => k && t.includes(String(k).toLowerCase()));
        const len = Math.max(0, ...hits.map((k) => String(k).length));
        if (hits.length > bestScore || (hits.length === bestScore && hits.length && len > bestLen)) { best = x; bestScore = hits.length; bestLen = len; }
      }
      b = best;
    }
    if (!b || !b.on) return null;
    const v = (b.variants || []).find((x) => (x.roomIds || []).includes(String(roomId)));
    const reply = String((v && v.reply) || b.reply || '').trim();
    const image = (v && v.image) || b.image || '';
    if (!reply) return null;
    return { text: reply, image, faqId: (b.kind || 'request') === 'faq' ? b.id : '' };
  };
  // 관리 화면에서 보낸 설정 검사 + 이미지(base64) 파일로 저장
  S.applySettings = (input) => {
    const clean = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
    const buttons = Array.isArray(input.guestButtons) ? input.guestButtons.slice(0, 10) : [];
    const out = [];
    fs.mkdirSync(uploadDir, { recursive: true });
    const resolveImage = (obj) => {
      let image = clean(obj.image, 200);
      if (!image.startsWith(uploadUrl) || !/^[a-z0-9]+\.(jpg|png|webp)$/.test(image.slice(uploadUrl.length))) image = '';
      const dataUrl = typeof obj.imageData === 'string' ? obj.imageData : '';
      const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
      if (m) {
        const buf = Buffer.from(m[2], 'base64');
        if (buf.length <= 3 * 1024 * 1024) {
          const name = crypto.randomBytes(8).toString('hex') + '.' + (m[1] === 'jpeg' ? 'jpg' : m[1]);
          fs.writeFileSync(path.join(uploadDir, name), buf);
          image = uploadUrl + name;
        }
      }
      return image;
    };
    const newId = (prefix) => prefix + crypto.randomBytes(3).toString('hex');
    for (const b of buttons) {
      const label = clean(b.label, 30);
      if (!label) continue;
      const variants = [];   // 방별 변형(묶음): 방 범위 + 다른 글/사진. 범위가 비면 버림
      for (const v of (Array.isArray(b.variants) ? b.variants.slice(0, 20) : [])) {
        const rooms = clean(v.rooms, 200);
        const roomIds = S.parseRoomSpec(rooms);
        if (!roomIds.length) continue;
        variants.push({ id: /^[a-z0-9_-]{1,20}$/i.test(String(v.id || '')) ? String(v.id) : newId('v'), rooms, roomIds, reply: clean(v.reply, 1000), image: resolveImage(v) });
      }
      out.push({
        id: /^[a-z0-9_-]{1,20}$/i.test(String(b.id || '')) ? String(b.id) : newId('b'),
        label, kind: b.kind === 'faq' ? 'faq' : 'request', on: !!b.on, reply: clean(b.reply, 1000), image: resolveImage(b),
        keywords: (Array.isArray(b.keywords) ? b.keywords : String(b.keywords || '').split(',')).map((k) => clean(k, 20)).filter(Boolean).slice(0, 10),
        suggest: (Array.isArray(b.suggest) ? b.suggest : String(b.suggest || '').split(',')).map((k) => clean(k, 40)).filter(Boolean).slice(0, 8),
        variants,
      });
    }
    if (!out.length) throw new Error('손님 버튼이 하나 이상 필요합니다.');
    const replies = (Array.isArray(input.staffReplies) ? input.staffReplies : String(input.staffReplies || '').split('\n')).map((r) => clean(r, 60)).filter(Boolean).slice(0, 12);
    const ev = input.event && typeof input.event === 'object' ? input.event : {};
    let link = clean(ev.link, 300);
    if (!/^https?:\/\/[^\s]+$/i.test(link)) link = '';
    const event = { on: !!ev.on, folded: !!ev.folded, title: clean(ev.title, 40), text: clean(ev.text, 500), link, linkLabel: clean(ev.linkLabel, 30) || '자세히 보기', image: resolveImage(ev) };
    const kk = input.kakao && typeof input.kakao === 'object' ? input.kakao : {};
    let klink = clean(kk.link, 300);
    if (!/^https?:\/\/[^\s]+$/i.test(klink)) klink = '';
    const kakao = { on: !!kk.on, compact: false, title: clean(kk.title, 40), text: clean(kk.text, 300), linkLabel: clean(kk.linkLabel, 30) || '카카오톡으로 연락하기', link: klink };
    const wn = input.warning && typeof input.warning === 'object' ? input.warning : {};
    const warning = { on: !!wn.on, text: clean(wn.text, 200) };
    S.settings = { ...S.settings, guestButtons: out, staffReplies: replies.length ? replies : DEFAULT_SETTINGS.staffReplies, event, kakao, warning };
    S.saveSettings();
    try {   // 더 이상 쓰지 않는 업로드 이미지 정리
      const used = new Set([...out.flatMap((b) => [b.image, ...(b.variants || []).map((v) => v.image)]), event.image].filter(Boolean).map((u) => u.slice(uploadUrl.length)));
      for (const f of fs.readdirSync(uploadDir)) if (!used.has(f)) fs.unlinkSync(path.join(uploadDir, f));
    } catch (e) {}
    return S.settings;
  };

  // ---------- 응답 시간 (통계·본사 비교 공통) ----------
  // 자동 답변으로 끝난 손님 메시지와 "감사합니다" 같은 인사는 답장이 필요 없는 것으로 봄.
  // 직원 답장 또는 '처리 완료'까지를 응답 시간으로, 퇴실(대화 비우기)은 답장 없이 끝난 것으로 봄.
  S.responseStats = (since, until = Date.now()) => {
    const rows = S.statsLog.filter((r) => r.at >= since && r.at <= until);
    const autoHandled = new Set(), lastGuest = {};   // 예전 기록엔 자동 처리 표시가 없어서 바로 뒤 자동 답변으로 판단
    for (const r of rows) {
      if (r.from === 'guest') lastGuest[r.room] = r;
      else if (r.from === 'auto' && lastGuest[r.room] && r.at - lastGuest[r.room].at < 5000) autoHandled.add(lastGuest[r.room]);
    }
    const guests = rows.filter((r) => r.from === 'guest');
    const need = new Set(guests.filter((r) => !r.auto && !autoHandled.has(r) && !isThanks(r.text)));
    const waits = [], open = {};
    let noReply = 0, closedLate = 0;
    for (const r of rows) {
      if (r.from === 'guest') { if (need.has(r) && !(r.room in open)) open[r.room] = r.at; }
      else if (r.from === 'staff' || r.from === 'handled') { if (r.room in open) { const w = r.at - open[r.room]; if (w <= 2 * 3600000) waits.push(w); delete open[r.room]; } }
      else if (r.from === 'system' && r.room in open) { noReply++; if (r.at - open[r.room] > 180000) closedLate++; delete open[r.room]; }
    }
    waits.sort((a, b) => a - b);
    const stillOpen = Object.values(open);
    return {
      requests: guests.length, needReply: need.size, answered: waits.length,
      avgWait: waits.length ? Math.round(waits.reduce((a, b) => a + b, 0) / waits.length) : null,
      medWait: waits.length ? waits[Math.floor(waits.length / 2)] : null,
      over3: waits.filter((w) => w > 180000).length + stillOpen.filter((t) => until - t > 180000).length + closedLate,
      unanswered: stillOpen.length + noReply,
      auto: rows.filter((r) => r.from === 'auto').length,
    };
  };

  // ---------- 통계 ----------
  S.buildStats = (days) => {
    const now = Date.now();
    const dayMs = 86400000;
    const since = now - days * dayMs;
    const allRows = S.statsLog.filter((r) => r.at >= since);
    const autoCount = allRows.filter((r) => r.from === 'auto').length;
    const faqViews = allRows.filter((r) => r.from === 'faq').length;
    const rows = allRows.filter((r) => r.from === 'guest' || r.from === 'staff');   // 자동 답변·퇴실 표시는 직원 응답으로 치지 않음
    const guest = rows.filter((r) => r.from === 'guest');
    const kst = (ts) => new Date(ts + KST_OFFSET);
    const dayKey = (ts) => kst(ts).toISOString().slice(0, 10);
    const todayKey = dayKey(now);
    const weekSince = now - 7 * dayMs;
    const byRoom = {};
    S.rooms.forEach((r) => { byRoom[r.id] = { id: r.id, name: r.name, guest: 0, staff: 0, last: null }; });
    rows.forEach((r) => { const b = byRoom[r.room]; if (!b) return; b[r.from === 'guest' ? 'guest' : 'staff']++; if (!b.last || r.at > b.last) b.last = r.at; });
    const byText = {};
    guest.forEach((r) => { byText[r.text] = (byText[r.text] || 0) + 1; });
    const byHour = Array.from({ length: 24 }, () => 0);
    guest.forEach((r) => { byHour[kst(r.at).getUTCHours()]++; });
    const byDay = {};
    for (let i = days - 1; i >= 0; i--) byDay[dayKey(now - i * dayMs)] = 0;
    guest.forEach((r) => { const k = dayKey(r.at); if (k in byDay) byDay[k]++; });
    // 응답 시간: 손님 메시지 뒤 같은 방의 첫 직원 답장(또는 처리 완료)까지 (2시간 넘으면 평균에서 제외)
    const rs = S.responseStats(since, now);
    return {
      days,
      totals: {
        today: guest.filter((r) => dayKey(r.at) === todayKey).length,
        week: guest.filter((r) => r.at >= weekSince).length,
        period: guest.length,
        all: S.statsLog.filter((r) => r.from === 'guest').length,
        staffPeriod: rows.length - guest.length,
        auto: autoCount,
        faqViews,
        activeRooms: Object.values(byRoom).filter((b) => b.guest > 0).length,
        avgWait: rs.avgWait, medWait: rs.medWait, answered: rs.answered, unanswered: rs.unanswered, over3: rs.over3,
      },
      byRoom: Object.values(byRoom).sort((a, b) => b.guest - a.guest || Number(a.id) - Number(b.id)),
      byText: Object.entries(byText).map(([text, n]) => ({ text, n })).sort((a, b) => b.n - a.n).slice(0, 10),
      byHour,
      byDay: Object.entries(byDay).map(([day, n]) => ({ day, n })),
    };
  };
  // ---------- 대화 기록 조회 ----------
  S.queryLog = (q) => {
    const today = new Date(Date.now() + KST_OFFSET).toISOString().slice(0, 10);
    const from = kstDayStart(q.from) ?? kstDayStart(today);
    const to = (kstDayStart(q.to) ?? kstDayStart(today)) + 86400000 - 1;
    const room = q.room && S.roomById[q.room] ? String(q.room) : '';
    const text = String(q.q || '').trim().toLowerCase();
    const rows = S.statsLog.filter((r) => r.at >= from && r.at <= to && (!room || r.room === room) && (!text || String(r.text).toLowerCase().includes(text)));
    return { from, to, room, text, total: rows.length, rows };
  };
  // 본사 화면용 요약
  S.summary = () => {
    const today = new Date(Date.now() + KST_OFFSET).toISOString().slice(0, 10);
    const todayCount = S.statsLog.filter((r) => r.from === 'guest' && new Date(r.at + KST_OFFSET).toISOString().slice(0, 10) === today).length;
    const unread = S.allSummaries().reduce((n, r) => n + r.unread, 0);
    return { id, key, name: S.name, isMain, roomCount: S.rooms.length, roomNames: S.rooms.map((r) => r.name), urlBase, todayCount, unread, total: S.statsLog.filter((r) => r.from === 'guest').length, online: S.staffConnected(), lastSeen: S.lastSeen(), readWait: S.readWait };
  };
  return S;
}
function kstDayStart(ymd) {               // 'YYYY-MM-DD'(한국 날짜) -> 그날 00:00 KST 의 epoch ms
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ''));
  if (!m) return null;
  return Date.UTC(+m[1], +m[2] - 1, +m[3]) - KST_OFFSET;
}

// =====================================================================
// 매장 목록: 기본 매장(main)은 환경변수, 나머지는 data/stores.json
// =====================================================================
let registry = {};
try { registry = JSON.parse(fs.readFileSync(STORES_FILE, 'utf8')); } catch (e) {}
function saveRegistry() { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(STORES_FILE, JSON.stringify(registry, null, 2)); }
// ---------- 초기 매장 목록 (stores.seed.json): 서버가 켜질 때 아직 없는 매장을 한 번만 만듦. 지운 매장은 다시 만들지 않음 ----------
const newPassword = () => { const chars = 'abcdefghjkmnpqrstuvwxyz23456789'; let p = ''; for (let i = 0; i < 8; i++) p += chars[crypto.randomInt(chars.length)]; return p; };
// 가맹용처럼 따로 띄운 서버는 환경변수 SEED_STORES=off 로 직영 매장을 만들지 않음
const SEED_OFF = /^(off|none|no|false|0)$/i.test(String(process.env.SEED_STORES || ''));
if (!SEED_OFF) try {
  const seed = JSON.parse(fs.readFileSync(path.join(__dirname, 'stores.seed.json'), 'utf8'));
  registry._seeded = Array.isArray(registry._seeded) ? registry._seeded : [];
  let changed = false;
  if (seed.main && seed.main.name && !(registry.main && registry.main.name)) { registry.main = { name: seed.main.name }; changed = true; }
  for (const st of (seed.stores || [])) {
    if (!STORE_ID_RE.test(st.id) || RESERVED_IDS.has(st.id) || registry[st.id] || registry._seeded.includes(st.id)) continue;
    registry[st.id] = { name: st.name, password: newPassword(), roomCount: st.roomCount, roomNames: st.roomNames || null };
    registry._seeded.push(st.id);
    changed = true;
    console.log(`[seed] 매장 생성: ${st.name} (${st.id}, 방 ${st.roomCount}개). 주소와 비밀번호는 /hq 에서 확인`);
  }
  if (changed) saveRegistry();
} catch (e) { if (e.code !== 'ENOENT') console.error('초기 매장 목록을 읽지 못했습니다.', e.message); }
const newKey = () => crypto.randomBytes(8).toString('base64url').replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 10).padEnd(10, 'x');
const stores = {};        // 매장 아이디 -> 매장
const storesByKey = {};   // 주소 코드 -> 매장
function mainConfig() {
  const m = registry.main || {};
  return { name: m.name || process.env.STORE_NAME || '벌툰', password: m.password || ADMIN_PASSWORD, roomCount: m.roomCount || ROOM_COUNT, roomNames: m.roomNames || (m.roomCount ? null : ROOM_NAMES), readWait: m.readWait };
}
stores.main = createStore('main', mainConfig());
let registryChanged = false;
for (const [id, cfg] of Object.entries(registry)) {
  if (id === 'main' || id.startsWith('_') || !STORE_ID_RE.test(id) || RESERVED_IDS.has(id)) continue;
  if (!cfg.key || !/^[a-z0-9]{10}$/.test(cfg.key)) { cfg.key = newKey(); registryChanged = true; }
  try { stores[id] = createStore(id, cfg); storesByKey[cfg.key] = stores[id]; } catch (e) { console.error(`[${id}] 매장을 불러오지 못했습니다.`, e.message); }
}
if (registryChanged) saveRegistry();
// 주소에 쓰는 값으로 매장 찾기: 'main' 또는 무작위 코드. 매장 아이디로는 못 찾음
function getStore(key) { if (!key || key === 'main') return stores.main; return storesByKey[key] || null; }
const storeById = (id) => stores[id] || null;   // 소켓 연결 뒤에는 매장 아이디로 찾음

// ---------- 웹 서버 ----------
const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public'), { setHeaders: (res) => res.set('Cache-Control', 'no-cache') }));
app.use(express.json({ limit: '8mb' }));
// 업로드 사진: /uploads/<파일>(기본 매장), /uploads/<매장>/<파일>
app.get('/uploads/:store/:file', (req, res, next) => {
  const st = stores[req.params.store];
  if (!st || st.isMain || !/^[a-z0-9]+\.(jpg|png|webp)$/.test(req.params.file)) return next();
  res.sendFile(path.join(st.uploadDir, req.params.file), { maxAge: '7d' }, (err) => { if (err) next(); });
});
app.use('/uploads', express.static(stores.main.uploadDir, { maxAge: '7d' }));

function baseUrl(req) {
  if (BASE_URL) return BASE_URL.replace(/\/$/, '');
  const proto = req.headers['x-forwarded-proto'] || req.protocol;
  const host = req.headers['x-forwarded-host'] || req.get('host');
  return `${proto}://${host}`;
}
// 비밀번호 틀리기 제한: 같은 IP 에서 10번 틀리면 10분 차단 (무작위 대입 방지)
const authFails = new Map();
const clientIp = (req) => String((req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '');
function isBlocked(ip) { const f = authFails.get(ip); return !!(f && f.until > Date.now()); }
function noteFail(ip) {
  const f = authFails.get(ip) || { count: 0, until: 0 };
  f.count += 1;
  if (f.count >= 10) { f.until = Date.now() + 10 * 60000; f.count = 0; }
  authFails.set(ip, f);
  if (authFails.size > 5000) authFails.clear();
}
function noteOk(ip) { authFails.delete(ip); }
function basicPassword(req) {
  const [scheme, encoded] = String(req.headers.authorization || '').split(' ');
  if (scheme !== 'Basic' || !encoded) return null;
  const idx = Buffer.from(encoded, 'base64').toString().indexOf(':');
  return idx < 0 ? '' : Buffer.from(encoded, 'base64').toString().slice(idx + 1);
}
// 직원 화면 보호: 그 매장 비밀번호 또는 본사 비밀번호. 매장마다 realm 이 달라 브라우저가 매장별로 따로 기억
const isMaster = (pw) => !!MASTER_PASSWORD && pw === MASTER_PASSWORD && MASTER_PASSWORD !== stores.main.password;
function adminAuth(req, res, next) {
  const ip = clientIp(req);
  if (isBlocked(ip)) return res.status(429).send('<meta charset="utf-8">비밀번호를 너무 많이 틀렸습니다. 10분 뒤에 다시 시도하세요.');
  const pw = basicPassword(req);
  if (pw !== null && (pw === req.store.password || isMaster(pw))) { noteOk(ip); return next(); }
  if (pw !== null) noteFail(ip);
  res.set('WWW-Authenticate', `Basic realm="bultoon-${req.store.key}"`);
  res.status(401).send(`<meta charset="utf-8">${req.store.name} 직원 전용 페이지입니다. 비밀번호를 입력하세요.`);
}
function hqAuth(req, res, next) {
  if (!MASTER_PASSWORD) return res.status(503).send('<meta charset="utf-8"><body style="font-family:sans-serif;padding:40px;line-height:1.7"><h2>본사 페이지가 꺼져 있습니다</h2>서버 환경변수 <b>MASTER_PASSWORD</b> 를 매장 비밀번호(ADMIN_PASSWORD)와 <b>다른 값</b>으로 설정하면 켜집니다.<br>Render 대시보드 → Environment → Add Environment Variable</body>');
  const ip = clientIp(req);
  if (isBlocked(ip)) return res.status(429).send('<meta charset="utf-8">비밀번호를 너무 많이 틀렸습니다. 10분 뒤에 다시 시도하세요.');
  const pw = basicPassword(req);
  if (pw !== null && isMaster(pw)) { noteOk(ip); return next(); }
  if (pw !== null) noteFail(ip);
  res.set('WWW-Authenticate', 'Basic realm="bultoon-hq"');
  res.status(401).send('<meta charset="utf-8">본사 전용 페이지입니다. 본사 비밀번호를 입력하세요.');
}
const pub = (f) => path.join(__dirname, 'public', f);
const fmtKST = (ts) => { const d = new Date(ts + KST_OFFSET); return d.toISOString().slice(0, 10) + ' ' + d.toISOString().slice(11, 16); };
const FROM_LABEL = { guest: '손님', staff: '직원', auto: '자동 답변', system: '시스템', faq: '안내 조회', handled: '처리 완료' };

// =====================================================================
// 매장 라우터: 기본 매장은 / 아래, 추가 매장은 /s/<매장아이디>/ 아래에 같은 경로로 붙음
// =====================================================================
const storeRouter = express.Router({ mergeParams: true });
storeRouter.use((req, res, next) => {
  const st = getStore(req.params.store);
  if (!st) return res.status(404).send('<meta charset="utf-8"><body style="font-family:sans-serif;text-align:center;padding:60px 20px"><h2>없는 주소입니다</h2></body>');
  req.store = st;
  next();
});
storeRouter.get('/', (req, res) => res.redirect(`${req.store.urlBase}/admin`));

// 손님 페이지: QR에 담기는 주소  /r/1-a8f3k2c1 ...
storeRouter.get('/r/:slug', (req, res) => {
  if (!req.store.parseSlug(req.params.slug)) return res.status(404).send('<meta charset="utf-8"><body style="font-family:sans-serif;text-align:center;padding:60px 20px"><h2>잘못된 주소입니다</h2><p>방에 붙어 있는 QR을 다시 찍어 주세요.</p></body>');
  res.sendFile(pub('guest.html'));
});
storeRouter.get('/api/guest-config', (req, res) => {
  const st = req.store;
  const roomId = st.parseSlug(req.query.room);
  const menu = st.guestMenu(roomId || '');
  res.json({
    store: { id: st.id, name: st.name },
    buttons: menu.requests,
    faq: roomId ? menu.faq : [],
    readWait: st.readWait,
    event: st.settings.event && st.settings.event.on && (st.settings.event.text || st.settings.event.title) ? st.settings.event : null,
    kakao: st.settings.kakao && st.settings.kakao.on && st.settings.kakao.link ? st.settings.kakao : null,
    warning: st.settings.warning && st.settings.warning.on && st.settings.warning.text ? st.settings.warning.text : '',
  });
});
storeRouter.get('/api/rooms', (req, res) => res.json(req.store.rooms));

// 직원 페이지
storeRouter.get('/admin', adminAuth, (req, res) => res.sendFile(pub('admin.html')));
// 포스 프로그램 서버 주소에 /admin 이나 손님 QR 주소까지 넣은 경우(…/admin/admin, …/r/코드/admin) 바른 직원 화면으로 보냄
storeRouter.get(/^\/(?:admin|r\/[^/]+)\/admin(?:\/.*)?$/, (req, res) => res.redirect(`${req.store.urlBase}/admin`));
storeRouter.get('/admin/qr', adminAuth, (req, res) => res.sendFile(pub('qr.html')));
storeRouter.get('/admin/stats', adminAuth, (req, res) => res.sendFile(pub('stats.html')));
storeRouter.get('/admin/log', adminAuth, (req, res) => res.sendFile(pub('log.html')));
storeRouter.get('/admin/settings', adminAuth, (req, res) => res.sendFile(pub('settings.html')));
storeRouter.get('/admin/config', adminAuth, (req, res) => {
  const st = req.store;
  res.json({ store: { id: st.id, key: st.key, name: st.name }, base: st.urlBase, password: st.password, observer: basicPassword(req) !== st.password, readWait: st.readWait, chatKeepHours: CHAT_KEEP_MS / 3600000, rooms: st.rooms.map((r) => ({ ...r, slug: st.roomSlug(r.id) })), baseUrl: baseUrl(req), guestBase: `${baseUrl(req)}${st.urlBase}`, staffReplies: st.settings.staffReplies });
});
// 기록 전체 삭제 (대화 + 통계). 통계 페이지의 버튼에서 호출
storeRouter.post('/admin/reset', adminAuth, (req, res) => {
  const st = req.store;
  st.reset();
  st.rooms.forEach((r) => io.to(`room:${st.id}:${r.id}`).emit('cleared'));
  io.to(`staff:${st.id}`).emit('reset');
  io.to(`staff:${st.id}`).emit('rooms', st.allSummaries());
  console.log(`[${st.id}] 기록 전체 삭제됨`);
  res.json({ ok: true });
});
storeRouter.get('/admin/log.json', adminAuth, (req, res) => {
  const st = req.store;
  const r = st.queryLog(req.query);
  const LIMIT = 3000;
  res.json({ ...r, store: { id: st.id, name: st.name }, truncated: r.rows.length > LIMIT, rows: r.rows.slice(-LIMIT).map((x) => ({ ...x, roomName: (st.roomById[x.room] || { name: x.room }).name })), roomNames: Object.fromEntries(st.rooms.map((x) => [x.id, x.name])) });
});
storeRouter.get('/admin/log.csv', adminAuth, (req, res) => {
  const st = req.store;
  const r = st.queryLog(req.query);
  const cell = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const lines = ['일시,방,보낸 쪽,내용,사진'];
  r.rows.forEach((x) => lines.push([fmtKST(x.at), (st.roomById[x.room] || { name: x.room }).name, FROM_LABEL[x.from] || x.from, x.text, x.image ? `${baseUrl(req)}${x.image}` : ''].map(cell).join(',')));
  const name = `bultoon-chat-${st.id}-${new Date(r.from + KST_OFFSET).toISOString().slice(0, 10)}_${new Date(r.to + KST_OFFSET).toISOString().slice(0, 10)}${r.room ? '_' + r.room + '번방' : ''}.csv`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
  res.send('﻿' + lines.join('\r\n'));   // BOM: 엑셀에서 한글 깨짐 방지
});
storeRouter.get('/admin/stats.json', adminAuth, (req, res) => res.json({ ...req.store.buildStats(Math.min(365, Math.max(1, parseInt(req.query.days || '30', 10) || 30))), store: { id: req.store.id, name: req.store.name } }));
storeRouter.get('/admin/settings.json', adminAuth, (req, res) => res.json({ ...req.store.settings, store: { id: req.store.id, name: req.store.name }, roomCount: req.store.rooms.length, roomNames: Object.fromEntries(req.store.rooms.map((r) => [r.id, r.name])) }));
storeRouter.post('/admin/settings', adminAuth, (req, res) => {
  try {
    const saved = req.store.applySettings(req.body || {});
    io.to(`staff:${req.store.id}`).to(`guests:${req.store.id}`).emit('settings');   // 손님·직원 화면 버튼 즉시 갱신
    res.json(saved);
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// QR 이미지 (직원만)
storeRouter.get('/api/qr/:room.png', adminAuth, async (req, res) => {
  const room = req.store.roomById[req.params.room];
  if (!room) return res.status(404).end();
  res.type('png');
  res.send(await QRCode.toBuffer(req.store.guestUrl(baseUrl(req), room.id), { width: 600, margin: 2, errorCorrectionLevel: 'M' }));
});
// 동그란 점 스타일 QR (SVG). 오류 정정 레벨 H라 점 스타일로도 잘 찍힘
storeRouter.get('/api/qr/:room.svg', adminAuth, (req, res) => {
  const room = req.store.roomById[req.params.room];
  if (!room) return res.status(404).end();
  const qr = QRCode.create(req.store.guestUrl(baseUrl(req), room.id), { errorCorrectionLevel: 'H' });
  const n = qr.modules.size, data = qr.modules.data;
  const dark = req.query.color ? '#' + String(req.query.color).replace(/[^0-9a-f]/gi, '').slice(0, 6) : '#1e1b4b';
  const accent = req.query.accent ? '#' + String(req.query.accent).replace(/[^0-9a-f]/gi, '').slice(0, 6) : '#f43f5e';
  const isFinder = (r, c) => (r < 7 && c < 7) || (r < 7 && c >= n - 7) || (r >= n - 7 && c < 7);
  let dots = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if (!data[r * n + c] || isFinder(r, c)) continue;
    dots += `<circle cx="${c + 0.5}" cy="${r + 0.5}" r="0.43"/>`;
  }
  const finder = (x, y) => `<rect x="${x}" y="${y}" width="7" height="7" rx="2.2" fill="${accent}"/><rect x="${x + 1}" y="${y + 1}" width="5" height="5" rx="1.5" fill="#fff"/><rect x="${x + 2}" y="${y + 2}" width="3" height="3" rx="1" fill="${accent}"/>`;
  res.type('svg').send(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" shape-rendering="geometricPrecision"><rect width="${n}" height="${n}" fill="#fff"/><g fill="${dark}">${dots}</g>${finder(0, 0)}${finder(n - 7, 0)}${finder(0, n - 7)}</svg>`);
});

// =====================================================================
// 본사 페이지 (/hq): 매장 목록, 추가, 이름·방·비밀번호 변경
// =====================================================================
app.get('/hq', hqAuth, (req, res) => res.sendFile(pub('hq.html')));
// 포스 프로그램 설치 파일 고정 주소 (버전이 바뀌어도 이 주소는 그대로)
app.get('/download', (req, res) => res.redirect('https://github.com/sukang-commits/room-chat/releases/download/desktop-latest/bultoon-chat-setup.exe'));
// 매장별 응대 현황 (오늘 / 최근 N일): 응답 시간 순위, 포스 접속 상태, 지금 답장 기다리는 방
app.get('/hq/overview.json', hqAuth, (req, res) => {
  const now = Date.now();
  const p = String(req.query.period || 'today');
  const days = p === 'today' ? 0 : Math.min(90, Math.max(1, parseInt(p, 10) || 7));
  const since = days ? now - days * 86400000 : kstDayStart(new Date(now + KST_OFFSET).toISOString().slice(0, 10));
  res.json({ now, since, period: days ? String(days) : 'today', stores: Object.values(stores).map((s) => {
    const rooms = s.allSummaries();
    return { id: s.id, name: s.name, isMain: s.id === 'main', urlBase: s.urlBase, online: s.staffConnected(), lastSeen: s.lastSeen(), clients: Object.values(staffClients[s.id] || {}).sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'desktop' ? -1 : 1)), ...s.responseStats(since, now), waitingNow: rooms.filter((r) => r.waitingSince).length, unread: rooms.reduce((n, r) => n + r.unread, 0) };
  }) });
});
app.get('/hq/stores.json', hqAuth, (req, res) => res.json({ baseUrl: baseUrl(req), stores: Object.values(stores).map((s) => ({ ...s.summary(), password: s.password })) }));
app.post('/hq/stores', hqAuth, (req, res) => {
  const b = req.body || {};
  const id = String(b.id || '').trim().toLowerCase();
  const name = String(b.name || '').trim().slice(0, 40);
  const password = String(b.password || '').trim().slice(0, 60);
  const roomNames = Array.isArray(b.roomNames) ? b.roomNames.map((x) => String(x).trim().slice(0, 20)).filter(Boolean).slice(0, 500) : null;
  // 방 개수는 보냈을 때만 바꿈 (이름·비밀번호만 바꿀 때 방 개수가 1개로 줄어들던 문제 수정)
  const rcIn = parseInt(b.roomCount, 10);
  const roomCount = Number.isFinite(rcIn) && rcIn > 0 ? Math.min(500, rcIn) : 0;
  if (id === 'main') {   // 기본 매장: 이름·비밀번호·방 개수 변경 (주소는 그대로, 대화·설정 유지)
    const m = registry.main || {};
    if (name) m.name = name;
    if (password) { if (password.length < 4) return res.status(400).json({ error: '비밀번호는 4자 이상이어야 합니다.' }); if (isMaster(password) || password === MASTER_PASSWORD) return res.status(400).json({ error: '본사 비밀번호와 같을 수 없습니다.' }); m.password = password; }
    if (roomNames) { m.roomNames = roomNames; delete m.roomCount; } else if (roomCount) { m.roomCount = roomCount; delete m.roomNames; }
    registry.main = m; saveRegistry();
    stores.main = createStore('main', mainConfig());
    return res.json({ ok: true, store: stores.main.summary() });
  }
  if (!STORE_ID_RE.test(id) || RESERVED_IDS.has(id)) return res.status(400).json({ error: '매장 아이디는 영문 소문자·숫자·하이픈 2~20자여야 합니다. (예: cheolsan, dongbaek)' });
  if (!name) return res.status(400).json({ error: '매장 이름을 입력하세요.' });
  const existing = stores[id];
  if (!existing && password.length < 4) return res.status(400).json({ error: '비밀번호는 4자 이상이어야 합니다.' });
  if (!existing && !roomNames && !roomCount) return res.status(400).json({ error: '방 개수를 입력하세요.' });
  const cfg = { key: existing ? existing.key : newKey(), readWait: existing ? existing.readWait : undefined, name, password: password || (existing ? existing.password : ''), roomCount: roomNames ? undefined : (roomCount || (existing ? existing.rooms.length : 1)), roomNames: roomNames || (existing && !roomCount ? (registry[id] || {}).roomNames : null) || null };
  registry[id] = cfg;
  saveRegistry();
  stores[id] = createStore(id, cfg);   // 방 목록·비밀번호가 바뀌면 다시 읽음 (대화·설정 파일은 그대로)
  storesByKey[cfg.key] = stores[id];
  res.json({ ok: true, store: stores[id].summary(), created: !existing });
});
// 새 기능(읽음 표시·답장 대기·포스 꺼짐 안내) 매장별로 켜고 끄기. 열려 있는 화면은 바로 바뀜
app.post('/hq/stores/:id/features', hqAuth, (req, res) => {
  const id = req.params.id;
  const st = stores[id];
  if (!st) return res.status(400).json({ error: '없는 매장입니다.' });
  const on = !!(req.body || {}).readWait;
  registry[id] = registry[id] || {};
  registry[id].readWait = on;
  saveRegistry();
  st.readWait = on;
  io.to(`guests:${id}`).emit('settings');
  io.to(`staff:${id}`).emit('settings');
  res.json({ ok: true, store: st.summary() });
});
// 주소 코드 새로 만들기 (주소가 새어 나갔을 때). 그 매장의 QR·포스 설정은 다시 해야 함
app.post('/hq/stores/:id/newkey', hqAuth, (req, res) => {
  const id = req.params.id;
  if (id === 'main' || !stores[id]) return res.status(400).json({ error: '없는 매장입니다.' });
  delete storesByKey[stores[id].key];
  registry[id].key = newKey(); saveRegistry();
  stores[id] = createStore(id, registry[id]); storesByKey[registry[id].key] = stores[id];
  res.json({ ok: true, store: stores[id].summary() });
});
// 기본 매장을 뺀 모든 매장의 비밀번호를 같은 값으로
app.post('/hq/stores-password', hqAuth, (req, res) => {
  const password = String((req.body || {}).password || '').trim().slice(0, 60);
  if (password.length < 4) return res.status(400).json({ error: '비밀번호는 4자 이상이어야 합니다.' });
  if (password === ADMIN_PASSWORD || isMaster(password)) return res.status(400).json({ error: '기본 매장 비밀번호나 본사 비밀번호와 같을 수 없습니다.' });
  const changed = [];
  for (const [id, st] of Object.entries(stores)) {
    if (st.isMain) continue;
    st.password = password; registry[id].password = password; changed.push(st.name);
  }
  saveRegistry();
  res.json({ ok: true, changed });
});
app.delete('/hq/stores/:id', hqAuth, (req, res) => {
  const id = req.params.id;
  if (id === 'main' || !stores[id]) return res.status(400).json({ error: '지울 수 없는 매장입니다.' });
  delete registry[id]; saveRegistry();
  const st = stores[id]; delete stores[id]; delete storesByKey[st.key];
  try { fs.renameSync(st.dir, `${st.dir}.deleted-${Date.now()}`); } catch (e) {}   // 데이터는 지우지 않고 이름만 바꿔 보관
  res.json({ ok: true });
});

app.use('/s/:store', storeRouter);
app.use('/', storeRouter);

// ---------- 실시간 소켓 ----------
io.on('connection', (socket) => {
  // 손님 입장: { store, room: 슬러그 }
  socket.on('guest:join', ({ store: sid, room: slug }, cb) => {
    const st = getStore(sid);
    const room = st && st.parseSlug(slug);
    if (!room) return cb && cb({ error: '잘못된 주소입니다. QR을 다시 찍어 주세요.' });
    socket.data.role = 'guest'; socket.data.store = st.id; socket.data.room = room;
    socket.join(`room:${st.id}:${room}`); socket.join(`guests:${st.id}`);
    cb && cb({ store: { id: st.id, name: st.name }, room: st.roomById[room], messages: st.history(room), version: BUILD_ID, readAt: st.data.lastRead[room] || 0, staffOnline: st.staffOnline(), readWait: st.readWait });
  });

  // 손님 메시지
  // 손님이 안내 탭에서 질문을 열어봄 (통계용)
  socket.on('guest:faq', ({ id }) => {
    const st = storeById(socket.data.store);
    if (socket.data.role !== 'guest' || !st) return;
    const b = (st.settings.guestButtons || []).find((x) => x.id === id);
    if (b) st.logStat({ room: socket.data.room, from: 'faq', text: b.label, at: Date.now() });
  });

  socket.on('guest:message', ({ text, quick, noAuto }, cb) => {
    const st = storeById(socket.data.store);
    const room = socket.data.room;
    if (socket.data.role !== 'guest' || !st || !room) return;
    text = String(text || '').trim().slice(0, 500);
    if (!text) return;
    // 자동 답변이 있으면 손님 메시지에 '자동 처리됨' 표시 -> 직원 화면에서 알림·안 읽음 없이 조용히 보임
    // (안내를 보고도 안 돼서 직원을 부르는 경우는 noAuto 로 자동 답변을 건너뜀)
    const auto = noAuto ? null : st.findAutoReply(text, typeof quick === 'string' ? quick : '', room);
    const msg = st.addMessage(room, 'guest', text, auto ? { auto: true } : {});
    io.to(`room:${st.id}:${room}`).emit('message', msg);
    io.to(`staff:${st.id}`).emit('message', msg);
    if (auto) {
      // faq: 안내 탭의 어느 질문에서 나온 답인지 (손님 화면이 그 질문을 펼쳐 보여줌)
      const am = st.addMessage(room, 'auto', auto.text, { ...(auto.image ? { image: auto.image } : {}), ...(auto.faqId ? { faq: auto.faqId } : {}) });
      io.to(`room:${st.id}:${room}`).emit('message', am);
      io.to(`staff:${st.id}`).emit('message', am);
    }
    io.to(`staff:${st.id}`).emit('rooms', st.allSummaries());
    cb && cb({ ok: true, auto: !!auto, faq: (auto && auto.faqId) || '' });
  });

  // 직원 입장: { store, password }
  socket.on('staff:join', ({ store: sid, password, observer, client }, cb) => {
    const st = getStore(sid);
    const ip = String((socket.handshake.headers['x-forwarded-for'] || '').split(',')[0].trim() || socket.handshake.address || '');
    if (isBlocked(ip)) return cb && cb({ error: '비밀번호를 너무 많이 틀렸습니다. 10분 뒤에 다시 시도하세요.' });
    if (!st || (password !== st.password && !isMaster(password))) { noteFail(ip); return cb && cb({ error: '비밀번호가 틀렸습니다.' }); }
    noteOk(ip);
    if (socket.data.counted && socket.data.store !== st.id) { staffLeft(socket.data.store, socket.id); socket.data.counted = false; }
    socket.data.role = 'staff'; socket.data.store = st.id;
    socket.join(`staff:${st.id}`);
    if (!socket.data.counted && !observer && password === st.password) {
      socket.data.counted = true;
      const c = client && typeof client === 'object' ? client : {};
      const ver = /^\d+\.\d+\.\d+$/.test(String(c.version || '')) ? String(c.version) : '';
      const name = String(c.pcName || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 30);
      (staffClients[st.id] = staffClients[st.id] || {})[socket.id] = c.desktop
        ? { kind: 'desktop', version: ver || '1.3 이하', name }
        : { kind: 'browser', device: c.device === '휴대폰' ? '휴대폰' : 'PC' };
      staffConn[st.id] = (staffConn[st.id] || 0) + 1;
      presenceSeen[st.id] = Date.now();
      broadcastPresence(st.id);
    }
    cb && cb({ store: { id: st.id, name: st.name }, rooms: st.allSummaries(), messages: st.data.messages, version: BUILD_ID });
  });

  // 직원 답장
  socket.on('staff:message', ({ room, text }, cb) => {
    const st = storeById(socket.data.store);
    if (socket.data.role !== 'staff' || !st || !st.roomById[room]) return;
    text = String(text || '').trim().slice(0, 500);
    if (!text) return;
    const msg = st.addMessage(room, 'staff', text);
    io.to(`room:${st.id}:${room}`).emit('message', msg);
    io.to(`staff:${st.id}`).emit('message', msg);
    io.to(`staff:${st.id}`).emit('rooms', st.allSummaries());
    cb && cb({ ok: true });
  });

  // 직원이 방을 열어봄 -> 읽음 처리
  socket.on('staff:read', ({ room }) => {
    const st = storeById(socket.data.store);
    if (socket.data.role !== 'staff' || !st || !st.roomById[room]) return;
    st.data.lastRead[room] = Date.now();
    st.save();
    io.to(`room:${st.id}:${room}`).emit('read', { at: st.data.lastRead[room] });   // 손님 화면: "직원이 확인했어요"
    io.to(`staff:${st.id}`).emit('rooms', st.allSummaries());
  });

  // 직원이 답장을 치는 중 -> 손님 화면에 "답장 쓰는 중…"
  socket.on('staff:typing', ({ room }) => {
    const st = storeById(socket.data.store);
    if (socket.data.role !== 'staff' || !st || !st.roomById[room]) return;
    const now = Date.now();
    if (now - (socket.data.typingAt || 0) < 1000) return;
    socket.data.typingAt = now;
    io.to(`room:${st.id}:${room}`).emit('typing');
  });

  // 처리 완료 (답장 없이 끝냄: 직접 가서 해결, 인사 등) -> 답장 대기에서 빠짐
  socket.on('staff:dismiss', ({ room }) => {
    const st = storeById(socket.data.store);
    if (socket.data.role !== 'staff' || !st || !st.roomById[room]) return;
    const now = Date.now();
    st.data.dismissed = st.data.dismissed || {};
    st.data.dismissed[room] = now;
    st.data.lastRead[room] = now;
    st.save();
    st.logStat({ room, from: 'handled', text: '처리 완료 (답장 없이)', at: now });
    io.to(`room:${st.id}:${room}`).emit('read', { at: now });
    io.to(`staff:${st.id}`).emit('rooms', st.allSummaries());
  });

  socket.on('disconnect', () => { if (socket.data.role === 'staff' && socket.data.counted) staffLeft(socket.data.store, socket.id); });

  // 직원이 방 대화 비우기 (퇴실 처리)
  socket.on('staff:clear', ({ room }) => {
    const st = storeById(socket.data.store);
    if (socket.data.role !== 'staff' || !st || !st.roomById[room]) return;
    if (st.history(room).length) st.logStat({ room, from: 'system', text: '퇴실 처리 (대화 비우기)', at: Date.now() });
    st.data.messages[room] = [];
    st.data.lastRead[room] = Date.now();
    if (st.data.dismissed) delete st.data.dismissed[room];
    st.save();
    io.to(`room:${st.id}:${room}`).emit('cleared');
    io.to(`staff:${st.id}`).emit('cleared', { room });
    io.to(`staff:${st.id}`).emit('rooms', st.allSummaries());
  });
});

// 직원 화면이 꺼짐/켜짐 바뀌면 그 매장 손님 화면에 알림 ("답장이 늦을 수 있어요" / "직원이 바로 확인합니다")
function broadcastPresence(storeId) {
  const st = stores[storeId];
  if (!st) return;
  const online = st.staffOnline();
  if (presenceShown[storeId] !== online) { presenceShown[storeId] = online; io.to(`guests:${storeId}`).emit('presence', { online }); }
}
function staffLeft(storeId, socketId) {
  if (staffClients[storeId] && socketId) delete staffClients[storeId][socketId];
  staffConn[storeId] = Math.max(0, (staffConn[storeId] || 0) - 1);
  if (!staffConn[storeId]) { presenceSeen[storeId] = Date.now(); savePresence(); }
}
setInterval(() => {
  const now = Date.now();
  for (const id of Object.keys(stores)) { if (staffConn[id] > 0) presenceSeen[id] = now; broadcastPresence(id); }
}, PRESENCE_TICK);
setInterval(savePresence, 60000);

// 채팅방 대화 자동 정리: 하루 지난 메시지를 손님·직원 화면에서 지움 (대화 기록·통계는 남음)
function pruneChats() {
  const cutoff = Date.now() - CHAT_KEEP_MS;
  for (const st of Object.values(stores)) {
    const changed = st.pruneOld(cutoff);
    if (!changed.length) continue;
    changed.forEach((room) => io.to(`room:${st.id}:${room}`).emit('pruned', { before: cutoff }));
    io.to(`staff:${st.id}`).emit('pruned', { rooms: changed, before: cutoff });
    io.to(`staff:${st.id}`).emit('rooms', st.allSummaries());
  }
}
pruneChats();
setInterval(pruneChats, PRUNE_TICK);

server.listen(PORT, () => {
  console.log(`방 채팅 서버 실행 중: http://localhost:${PORT} (버전 ${BUILD_ID})`);
  console.log(`직원 화면: http://localhost:${PORT}/admin  (비밀번호: ${ADMIN_PASSWORD})`);
  console.log(`본사 화면: http://localhost:${PORT}/hq ${MASTER_PASSWORD ? '' : '(꺼짐: MASTER_PASSWORD 를 ADMIN_PASSWORD 와 다른 값으로 설정하세요)'}`);
  console.log(`매장: ${Object.values(stores).map((s) => `${s.name}(${s.id}, 방 ${s.rooms.length}개)`).join(', ')}`);
});
