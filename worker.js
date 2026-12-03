import HTML from './index.html';
import { DurableObject } from 'cloudflare:workers';

const ADMIN_ACTIONS = {
  '/start': { gameActive: true },
  '/stop': { gameActive: false },
  '/reset': { gameActive: false, seats: null }
};
const SEAT_COUNT = 1000;
const CLAIM_ACTION = 'seat_claim';
const PARTICIPANT_EMAILS_PATH = 'participantEmails';
const QUIZ_THRESHOLD = 1000;
const QUIZ_LIFETIME_MS = 2 * 60 * 1000;
const QUIZ_RESTART = '좌석을 선택해 다시 신청해 주세요.';
const QUIZ_QUESTIONS = [
  { type: 'text', prompt: '1 + 1은?', answers: ['2'] },
  { type: 'text', prompt: 'abcd 다음 알파벳은?', answers: ['e'] },
  { type: 'text', prompt: '대한민국의 수도', answers: ['서울', '서울시', '서울특별시'] },
  { type: 'ox', prompt: '1년은 12개월이다.', options: ['O', 'X'], answers: ['o'] },
  { type: 'ox', prompt: '4 + 4는 9이다.', options: ['O', 'X'], answers: ['x'] },
  { type: 'choice', prompt: '일주일은 며칠인가요?', options: ['3일', '5일', '6일', '7일', '10일'], answers: ['7일'] },
  { type: 'choice', prompt: '다음 중 과일은?', options: ['연필', '사과', '의자', '책', '신발'], answers: ['사과'] },
  { type: 'choice', prompt: '다음 중 신라면은?', options: ['상나라', '싱라면', '신라면', '너라면', '집가자'], answers: ['신라면'] }
];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const releaseId = env.CF_VERSION_METADATA?.id;
    try {
      if (request.method === 'GET' && url.pathname === '/config') {
        return json({ releaseId, turnstileSiteKey: env.TURNSTILE_SITE_KEY || '' });
      }
      const syncProfile = request.method === 'POST' && url.pathname === '/profile/sync';
      if (syncProfile || (url.pathname === '/profile' && ['GET', 'PUT'].includes(request.method))) {
        return await handleProfile(request, env, ctx, syncProfile);
      }
      if (request.method === 'POST' && url.pathname === '/claim') {
        return await handleClaim(request, env, ctx, url.hostname, releaseId);
      }
      if ((request.method === 'POST' && (url.pathname === '/admin/verify' || Object.hasOwn(ADMIN_ACTIONS, url.pathname))) ||
          (request.method === 'GET' && url.pathname === '/admin/leaderboard-emails')) {
        return await handleAdmin(request, env, url.pathname, releaseId);
      }
    } catch {
      return error('서버에서 처리하지 못했습니다. 잠시 후 다시 시도하세요.', 500);
    }

    if (request.method === 'GET' && url.pathname === '/') {
      return new Response(HTML.replace('__WORKER_RELEASE_ID__', releaseId ?? ''), {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }
      });
    }
    return error('요청한 경로를 찾을 수 없습니다.', 404);
  }
};

function bearerToken(request) {
  const authorization = request.headers.get('Authorization') || '';
  return authorization.match(/^Bearer (\S+)$/)?.[1];
}

async function authenticate(idToken, env) {
  if (!idToken) return null;
  const payload = idToken.match(/^[\w-]+\.([\w-]+)\.[\w-]+$/)?.[1];
  if (!payload) return null;

  const lookup = new URL('https://identitytoolkit.googleapis.com/v1/accounts:lookup');
  lookup.searchParams.set('key', env.FIREBASE_API_KEY);
  const authRes = await fetch(lookup, jsonRequest('POST', { idToken }));
  if (authRes.status === 400 || authRes.status === 401 || authRes.status === 403) return null;
  if (!authRes.ok) throw new Error('Firebase Authentication unavailable');
  const account = await authRes.json();
  const user = account.users?.[0];
  if (!user?.localId || user.disabled) return null;

  // Firebase has accepted the ID token. Read its sign-in provider and project.
  const bytes = Uint8Array.from(atob(payload.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
  const claims = JSON.parse(new TextDecoder().decode(bytes));
  if (claims.aud !== env.FIREBASE_PROJECT_ID ||
      claims.iss !== `https://securetoken.google.com/${env.FIREBASE_PROJECT_ID}` ||
      claims.sub !== user.localId) {
    return null;
  }
  return {
    uid: user.localId,
    provider: claims.firebase?.sign_in_provider,
    authTime: claims.auth_time,
    email: user.emailVerified === true ? readEmail(user.email) : null
  };
}

async function handleAdmin(request, env, path, releaseId) {
  if (!releaseId) return error('사이트 버전을 확인할 수 없습니다. 잠시 후 다시 시도해 주세요.', 503);
  if (request.headers.get('X-Release-Id') !== releaseId) {
    return json({ code: 'UPDATE_REQUIRED', error: '사이트가 업데이트되었습니다. 새로고침 후 다시 인증해 주세요.' }, 403);
  }

  const userToken = bearerToken(request);
  const adminToken = request.headers.get('X-Admin-Token');
  const proof = request.headers.get('X-Admin-Session');
  const verifying = path === '/admin/verify';
  if (!userToken || !adminToken || (!verifying && !/^[A-Za-z0-9+/]{43}=$/.test(proof))) {
    return error('관리자 인증이 필요합니다.', 403);
  }
  if (!env.ADMIN_UID || !env.FIREBASE_SECRET) return error('관리자 계정 설정이 필요합니다.', 503);

  const releaseTime = Date.parse(env.CF_VERSION_METADATA.timestamp);
  if (!Number.isFinite(releaseTime)) return error('사이트 버전을 확인할 수 없습니다. 잠시 후 다시 시도해 주세요.', 503);

  const [user, admin] = await Promise.all([authenticate(userToken, env), authenticate(adminToken, env)]);
  const authTime = admin?.authTime;
  if (user?.provider !== 'google.com' || admin?.provider !== 'password' || admin.uid !== env.ADMIN_UID ||
      !Number.isInteger(authTime) || authTime <= 0 || authTime * 1000 > Date.now() ||
      authTime < Math.floor(releaseTime / 1000)) {
    return error('관리자 인증이 필요합니다.', 403);
  }

  const encoder = new TextEncoder();
  const signingKey = await crypto.subtle.importKey('raw', encoder.encode(env.FIREBASE_SECRET),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  // Firebase keeps auth_time stable when it refreshes an ID token.
  const sessionData = encoder.encode(JSON.stringify(['admin-session', releaseId, user.uid, user.authTime, admin.uid, authTime]));
  if (verifying) {
    const signature = await crypto.subtle.sign('HMAC', signingKey, sessionData);
    const adminSessionProof = btoa(String.fromCharCode(...new Uint8Array(signature)));
    return json({ adminSessionProof });
  }
  const signature = Uint8Array.from(atob(proof), char => char.charCodeAt(0));
  if (!await crypto.subtle.verify('HMAC', signingKey, signature, sessionData)) {
    return error('관리자 인증이 필요합니다.', 403);
  }

  if (path === '/admin/leaderboard-emails') return await handleLeaderboardEmails(env);

  const result = await fetch(databaseUrl(env), jsonRequest('PATCH', ADMIN_ACTIONS[path]));
  if (!result.ok) return error('게임 상태를 변경하지 못했습니다.', 502);
  return json({ success: true });
}

async function handleLeaderboardEmails(env) {
  const message = '참가자 이메일을 불러오지 못했습니다.';

  try {
    const seatsResponse = await fetch(databaseUrl(env, 'seats'));
    if (!seatsResponse.ok) return error(message, 502);
    const seats = await seatsResponse.json();
    const uids = new Set();
    for (const seat of Object.values(seats ?? {})) {
      if (typeof seat?.name === 'string' && typeof seat.playerId === 'string' && seat.playerId) {
        uids.add(seat.playerId);
      }
      if (uids.size === SEAT_COUNT) break;
    }

    const emails = [];
    if (uids.size) {
      const response = await fetch(databaseUrl(env, PARTICIPANT_EMAILS_PATH));
      if (!response.ok) return error(message, 502);
      const records = (await response.json()) ?? {};
      for (const uid of uids) {
        const email = Object.hasOwn(records, uid) ? readEmail(records[uid]) : null;
        if (email) emails.push({ uid, email });
      }
    }
    return json({ emails });
  } catch {
    return error(message, 502);
  }
}

async function saveParticipantEmail(env, { uid, email }) {
  try {
    const url = databaseUrl(env, `${PARTICIPANT_EMAILS_PATH}/${encodeURIComponent(uid)}`);
    const response = await fetch(url, email ? jsonRequest('PUT', email) : { method: 'DELETE' });
    if (!response.ok) console.warn('Participant email sync failed', response.status);
  } catch {
    console.warn('Participant email sync failed');
  }
}

async function handleProfile(request, env, ctx, syncProfile) {
  const user = await authenticate(bearerToken(request), env);
  if (user?.provider !== 'google.com') return error('Google 로그인이 필요합니다.', 401);

  const url = databaseUrl(env, `profiles/${encodeURIComponent(user.uid)}`);
  if (syncProfile) ctx.waitUntil(saveParticipantEmail(env, user));
  if (request.method !== 'PUT') {
    const result = await fetch(url);
    if (!result.ok) return error('계정 설정을 불러오지 못했습니다.', 502);
    return json({ profile: readProfile(await result.json()) });
  }

  const profile = readProfile(await request.json().catch(() => null));
  if (!profile) return error('닉네임은 1~20자로 입력하고 좌석 색상을 선택하세요.', 400);
  const result = await fetch(url, jsonRequest('PUT', profile));
  if (!result.ok) return error('계정 설정을 저장하지 못했습니다.', 502);
  return json({ profile });
}

async function handleClaim(request, env, ctx, hostname, releaseId) {
  if (!releaseId) return error('사이트 버전을 확인할 수 없습니다. 잠시 후 다시 시도해 주세요.', 503);

  const { seatId, turnstileToken, quizId, answer, releaseId: pageReleaseId } = (await request.json().catch(() => null)) ?? {};
  if (pageReleaseId !== releaseId) {
    return json({ code: 'UPDATE_REQUIRED', error: '사이트가 업데이트되었습니다. 새로고침 후 다시 신청해 주세요.' }, 409);
  }
  if (!Number.isInteger(seatId) || seatId < 0 || seatId >= SEAT_COUNT) {
    return error('유효한 좌석을 선택하세요.', 400);
  }
  const answeringQuiz = quizId !== undefined || answer !== undefined;
  if (answeringQuiz && (typeof quizId !== 'string' || !/^[0-9a-f-]{36}$/.test(quizId) ||
      typeof answer !== 'string' || !answer.trim() || answer.length > 80 || turnstileToken !== undefined)) {
    return error('유효한 답을 입력해 주세요.', 400);
  }
  if (!answeringQuiz && (typeof turnstileToken !== 'string' || !turnstileToken.trim() || turnstileToken.length > 2048)) {
    return error('사람 확인을 완료한 뒤 신청하세요.', 400);
  }
  if (!answeringQuiz && (!env.TURNSTILE_SECRET_KEY || !env.TURNSTILE_SITE_KEY)) {
    return error('사람 확인 설정을 사용할 수 없습니다.', 503);
  }

  const user = await authenticate(bearerToken(request), env);
  if (user?.provider !== 'google.com') return error('Google 로그인이 필요합니다.', 401);

  const profileRes = await fetch(databaseUrl(env, `profiles/${encodeURIComponent(user.uid)}`));
  if (!profileRes.ok) return error('계정 설정을 불러오지 못했습니다.', 502);
  const profile = readProfile(await profileRes.json());
  if (!profile) return error('계정 설정에서 닉네임과 색상을 먼저 저장하세요.', 422);

  if (!answeringQuiz) {
    const verifyRes = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify',
      jsonRequest('POST', { secret: env.TURNSTILE_SECRET_KEY, response: turnstileToken }));
    if (!verifyRes.ok) return error('사람 확인 서비스에 연결하지 못했습니다.', 502);
    const verification = await verifyRes.json();
    if (verification.success !== true || verification.action !== CLAIM_ACTION || verification.hostname !== hostname) {
      return error('사람 확인에 실패했습니다. 다시 확인한 뒤 신청하세요.', 403);
    }
  }

  const account = env.ACCOUNT_CLAIMS.get(env.ACCOUNT_CLAIMS.idFromName(user.uid));
  const result = await account.fetch('https://claims.internal/',
    jsonRequest('POST', { uid: user.uid, seatId, profile, releaseId, quizId, answer }));
  if (result.ok) ctx.waitUntil(saveParticipantEmail(env, user));
  return result;
}

async function requireActiveGame(env) {
  const activeRes = await fetch(databaseUrl(env, 'gameActive'));
  if (!activeRes.ok) return error('게임 상태를 확인하지 못했습니다.', 502);
  if (await activeRes.json() !== true) return error('게임이 진행 중일 때 신청할 수 있습니다.', 403);
  return null;
}

async function reserveSeat(env, { uid, seatId, profile }) {
  const inactive = await requireActiveGame(env);
  if (inactive) return inactive;
  const seat = {
    name: profile.nickname,
    color: profile.color,
    playerId: uid,
    claimedAt: { '.sv': 'timestamp' }
  };
  const result = await fetch(databaseUrl(env, `seats/${seatId}`), {
    ...jsonRequest('PUT', seat),
    headers: { 'Content-Type': 'application/json', 'If-Match': 'null_etag' }
  });
  if (result.status === 412) return error('이미 신청된 좌석입니다.', 409);
  if (!result.ok) return error('좌석을 저장하지 못했습니다.', 502);
  return json({ success: true });
}

function randomIndex(size) {
  const sample = new Uint32Array(1);
  const limit = 2 ** 32 - (2 ** 32 % size);
  do {
    crypto.getRandomValues(sample);
  } while (sample[0] >= limit);
  return sample[0] % size;
}

export class AccountClaims extends DurableObject {
  #queue = Promise.resolve();

  async fetch(request) {
    const claim = await request.json();
    // Keep the count, draw, and seat write in order for this account.
    const result = this.#queue.then(() => this.#claim(claim));
    this.#queue = result.catch(() => {});
    return result;
  }

  async #claim(claim) {
    const { uid, seatId, releaseId, quizId, answer } = claim;
    const response = await fetch(databaseUrl(this.env, 'seats'));
    if (!response.ok) return error('계정의 예약 횟수를 확인하지 못했습니다.', 502);

    const bookings = Object.entries(await response.json() ?? {}).filter(([, seat]) => seat?.playerId === uid);
    if (quizId === undefined && bookings.length < QUIZ_THRESHOLD) return reserveSeat(this.env, claim);

    const fingerprint = JSON.stringify(bookings.map(([key, seat]) => [key, seat.claimedAt ?? null]));
    const stored = await this.ctx.storage.get('draw');
    const state = stored?.fingerprint === fingerprint ? stored : null;

    if (quizId !== undefined) {
      const quiz = state?.quiz;
      if (!quiz || quiz.id !== quizId || quiz.seatId !== seatId || quiz.releaseId !== releaseId || quiz.expiresAt <= Date.now()) {
        return json({ code: 'QUIZ_RESTART', error: `문제가 만료되었거나 신청이 변경되었습니다. ${QUIZ_RESTART}` }, 409);
      }
      await this.ctx.storage.put('draw', { ...state, quiz: null });
      const normalized = answer.normalize('NFKC').trim().toLowerCase();
      if (QUIZ_QUESTIONS[quiz.questionIndex].answers.includes(normalized)) return reserveSeat(this.env, claim);
      return json({ code: 'QUIZ_INCORRECT', error: `정답이 아닙니다. ${QUIZ_RESTART}` }, 422);
    }

    const draw = state ?? { fingerprint, required: randomIndex(3) === 0, quiz: null };
    if (!state) await this.ctx.storage.put('draw', draw);
    if (!draw.required) return reserveSeat(this.env, claim);

    const inactive = await requireActiveGame(this.env);
    if (inactive) return inactive;
    const seat = await fetch(databaseUrl(this.env, `seats/${seatId}`));
    if (!seat.ok) return error('좌석 상태를 확인하지 못했습니다.', 502);
    if (await seat.json() !== null) return error('이미 신청된 좌석입니다.', 409);

    const questionIndex = randomIndex(QUIZ_QUESTIONS.length);
    const quiz = { id: crypto.randomUUID(), questionIndex, seatId, releaseId, expiresAt: Date.now() + QUIZ_LIFETIME_MS };
    await this.ctx.storage.put('draw', { ...draw, quiz });
    const { type, prompt, options } = QUIZ_QUESTIONS[questionIndex];
    return json({ code: 'QUIZ_REQUIRED', quizId: quiz.id, question: { type, prompt, options } }, 409);
  }
}

function readEmail(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : null;
}

function readProfile(value) {
  if (typeof value?.nickname !== 'string' || typeof value.color !== 'string') return null;
  const nickname = value.nickname.trim();
  if (!nickname || nickname.length > 20 || !/^#[0-9a-f]{6}$/i.test(value.color)) return null;
  return { nickname, color: value.color.toLowerCase() };
}

function databaseUrl(env, path = '') {
  if (!env.FIREBASE_SECRET) throw new Error('Missing FIREBASE_SECRET');
  const url = new URL(`${env.FIREBASE_DB_URL.replace(/\/$/, '')}/${path}.json`);
  url.searchParams.set('auth', env.FIREBASE_SECRET);
  return url;
}

function jsonRequest(method, body) {
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  };
}

function error(message, status) {
  return json({ error: message }, status);
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}
