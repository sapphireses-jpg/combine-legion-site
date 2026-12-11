// HIKER Studio 최소판 — 업무·우편함·승인 3탭.
// 브라우저는 publishable key와 로그인 세션만 쓴다. 조회·쓰기 권한은 전부 DB의 RLS가 판정한다.
// 화면에 넣는 모든 글은 textContent로만 넣는다(우편 본문 등은 AI가 쓴 자료이므로 HTML로 해석하지 않는다).
(function () {
  'use strict';

  const root = document.getElementById('app');
  const cfg = window.HIKER_STUDIO_CONFIG;
  if (!cfg || !window.supabase) {
    root.textContent = '설정 또는 라이브러리를 불러오지 못했습니다.';
    return;
  }
  const sb = window.supabase.createClient(cfg.url, cfg.key, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }
  });

  const STATUS = {
    in_progress: { label: '진행 중', cls: 's-progress', rank: 0 },
    in_review: { label: '검토 중', cls: 's-review', rank: 1 },
    awaiting_approval: { label: '승인 대기', cls: 's-approval', rank: 2 },
    blocked: { label: '막힘', cls: 's-blocked', rank: 3 },
    ready: { label: '착수 가능', cls: 's-ready', rank: 4 },
    backlog: { label: '예정', cls: 's-backlog', rank: 5 },
    verified: { label: '검증 완료', cls: 's-done', rank: 6 },
    done: { label: '종료', cls: 's-done', rank: 7 }
  };
  const STATUS_ORDER = ['backlog', 'ready', 'in_progress', 'in_review', 'awaiting_approval', 'blocked', 'verified', 'done'];
  const WHO = { owner: '오너', gpt: 'GPT', claude: 'Claude', system: '시스템' };
  const KIND = { message: '메시지', handoff: '인계', review: '검토', blocker: '막힘', report: '보고' };
  const REQ = { pending: '확인 전', pass: '통과', fail: '미통과' };
  const APPROVAL = { pending: '대기', approved: '승인', changes_requested: '수정 요청', deferred: '보류' };
  const ART = { design: '기획', pr: 'PR', commit: '커밋', build: '빌드', art: '아트', test: '시험', other: '기타' };

  const S = {
    phase: 'boot', // boot | login | denied | app
    user: null, role: null, deniedWhy: null,
    tab: 'tasks', data: null, loading: false, error: null, loadedAt: 0,
    fAssignee: 'all', fStatus: 'open', box: 'inbox',
    openTask: null, openMail: null,
    notes: {}, apprErr: {}, apprBusy: null, flash: null
  };

  // ---------- 작은 도구 ----------
  function h(tag, props) {
    const el = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(function (k) {
        const v = props[k];
        if (v == null || v === false) return;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
        else el.setAttribute(k, v === true ? '' : v);
      });
    }
    for (let i = 2; i < arguments.length; i++) add(el, arguments[i]);
    return el;
  }
  function add(el, kid) {
    if (kid == null || kid === false) return;
    if (Array.isArray(kid)) { kid.forEach(function (k) { add(el, k); }); return; }
    el.appendChild(typeof kid === 'string' || typeof kid === 'number' ? document.createTextNode(String(kid)) : kid);
  }
  // 글 속의 https 주소만 링크로 바꾼다. 나머지는 그대로 글자로 둔다.
  function rich(text) {
    const frag = document.createDocumentFragment();
    String(text || '').split(/(https:\/\/[^\s<>"'`)\]]+)/g).forEach(function (part, i) {
      if (!part) return;
      if (i % 2 === 0) { frag.appendChild(document.createTextNode(part)); return; }
      const m = part.match(/^(.*?)([.,;:!?]*)$/);
      frag.appendChild(h('a', { href: m[1], target: '_blank', rel: 'noopener noreferrer', text: m[1] }));
      if (m[2]) frag.appendChild(document.createTextNode(m[2]));
    });
    return frag;
  }
  const DF = new Intl.DateTimeFormat('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  function when(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const min = (Date.now() - d.getTime()) / 60000;
    if (min >= 0 && min < 1) return '방금';
    if (min >= 0 && min < 60) return Math.floor(min) + '분 전';
    if (min >= 0 && min < 1440) return Math.floor(min / 60) + '시간 전';
    return DF.format(d);
  }
  function msg(e) {
    const t = (e && (e.message || e.error_description)) || String(e || '알 수 없는 오류');
    if (/Owner access required/i.test(t)) return '오너만 할 수 있는 작업입니다.';
    if (/already resolved/i.test(t)) return '이미 처리된 승인입니다. 새로 고침해 주세요.';
    if (/Outcome and reason required/i.test(t)) return '처리 결과와 이유를 모두 입력해야 합니다.';
    if (/Dependency must be done/i.test(t)) return '선행 업무가 끝나지 않아 이 상태로 둘 수 없습니다.';
    if (/row-level security|permission denied/i.test(t)) return '권한이 없습니다.';
    if (/JWT expired|invalid JWT/i.test(t)) return '로그인이 만료되었습니다. 다시 로그인해 주세요.';
    if (/Failed to fetch|NetworkError|Load failed/i.test(t)) return '네트워크 연결을 확인해 주세요.';
    return t;
  }
  function chip(text) { return h('span', { class: 'chip', text: text }); }
  function st(status) {
    const s = STATUS[status] || { label: status, cls: 's-backlog' };
    return h('span', { class: 'st ' + s.cls, text: s.label });
  }
  function field(label, control) { return h('label', { class: 'field' }, h('span', { text: label }), control); }
  function select(options, value) {
    const el = h('select');
    options.forEach(function (o) { el.appendChild(h('option', { value: o[0], text: o[1], selected: o[0] === value })); });
    return el;
  }
  function byNext(a, b) {
    const ra = (STATUS[a.status] || {}).rank, rb = (STATUS[b.status] || {}).rank;
    return (ra - rb) || (a.priority - b.priority) || (a.id < b.id ? -1 : 1);
  }
  function taskOf(id) { return S.data.tasks.filter(function (t) { return t.id === id; })[0]; }

  // ---------- 덮개(입력 창) ----------
  function closeSheet() { const o = document.getElementById('overlay'); if (o) o.remove(); }
  function openSheet(title, body) {
    closeSheet();
    const sheet = h('div', { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
      h('div', { class: 'row' },
        h('h2', { class: 'grow', text: title }),
        h('button', { class: 'btn small ghost', type: 'button', text: '닫기', onclick: closeSheet })),
      body);
    document.body.appendChild(h('div', { class: 'overlay', id: 'overlay' }, sheet));
  }

  // ---------- 로그인·권한 ----------
  function enter(user) {
    S.user = user; S.phase = 'boot'; render();
    sb.from('studio_members').select('role').eq('user_id', user.id).maybeSingle().then(function (r) {
      if (r.error) { S.phase = 'denied'; S.deniedWhy = msg(r.error); render(); return; }
      if (!r.data) { S.phase = 'denied'; S.deniedWhy = null; render(); return; }
      S.role = r.data.role; S.phase = 'app'; S.error = null; render(); refresh();
    }).catch(function (e) { S.phase = 'denied'; S.deniedWhy = msg(e); render(); });
  }
  function leave() {
    closeSheet();
    sb.auth.signOut().catch(function () {}).then(function () {
      S.user = null; S.role = null; S.data = null; S.error = null; S.phase = 'login'; render();
    });
  }
  function viewLogin() {
    const email = h('input', { type: 'email', autocomplete: 'username', inputmode: 'email', required: true });
    const pw = h('input', { type: 'password', autocomplete: 'current-password', required: true });
    const err = h('p', { class: 'err', role: 'alert' });
    const btn = h('button', { class: 'btn primary', type: 'submit', text: '로그인' });
    return h('form', {
      class: 'login card',
      onsubmit: function (ev) {
        ev.preventDefault();
        btn.disabled = true; err.textContent = '';
        sb.auth.signInWithPassword({ email: email.value.trim(), password: pw.value }).then(function (r) {
          btn.disabled = false;
          if (r.error) {
            err.textContent = /invalid login credentials/i.test(r.error.message) ? '이메일 또는 비밀번호가 맞지 않습니다.'
              : /not confirmed/i.test(r.error.message) ? '이메일 인증이 끝나지 않은 계정입니다.' : msg(r.error);
            return;
          }
          enter(r.data.user);
        }).catch(function (e) { btn.disabled = false; err.textContent = msg(e); });
      }
    },
      h('h1', { text: 'HIKER STUDIO' }),
      h('p', { class: 'muted small', text: '등록된 스튜디오 멤버만 들어올 수 있습니다.' }),
      field('이메일', email), field('비밀번호', pw),
      h('div', { class: 'form-actions' }, btn), err);
  }
  function viewDenied() {
    return h('div', { class: 'login card' },
      h('h1', { text: '접근할 수 없습니다' }),
      h('p', { class: 'pre', text: S.deniedWhy
        ? '멤버 확인 중 오류가 났습니다.\n' + S.deniedWhy
        : '이 계정은 스튜디오 멤버로 등록되어 있지 않아 데이터를 볼 수 없습니다.' }),
      h('p', { class: 'muted small', text: S.user ? S.user.email : '' }),
      h('div', { class: 'form-actions' },
        h('button', { class: 'btn', type: 'button', text: '다시 확인', onclick: function () { enter(S.user); } }),
        h('button', { class: 'btn primary', type: 'button', text: '로그아웃', onclick: leave })));
  }

  function pwMsg(e) {
    const t = (e && e.message) || '';
    if (/different from the old/i.test(t)) return '이전과 다른 비밀번호를 입력해 주세요.';
    if (/at least|too short|weak/i.test(t)) return '비밀번호가 너무 짧거나 단순합니다.';
    if (/reauth/i.test(t)) return '보안 설정 때문에 로그아웃한 뒤 다시 로그인하고 시도해 주세요.';
    return msg(e);
  }
  function passwordForm() {
    const p1 = h('input', { type: 'password', autocomplete: 'new-password' });
    const p2 = h('input', { type: 'password', autocomplete: 'new-password' });
    const err = h('p', { class: 'err', role: 'alert' });
    const btn = h('button', { class: 'btn primary', type: 'submit', text: '바꾸기' });
    openSheet('비밀번호 변경', h('form', {
      novalidate: true,
      onsubmit: function (ev) {
        ev.preventDefault();
        if (p1.value.length < 8) { err.textContent = '8자 이상으로 정해 주세요.'; return; }
        if (p1.value !== p2.value) { err.textContent = '두 칸의 비밀번호가 서로 다릅니다.'; return; }
        btn.disabled = true; err.textContent = '';
        sb.auth.updateUser({ password: p1.value, data: { temp_password: false } }).then(function (r) {
          btn.disabled = false;
          if (r.error) { err.textContent = pwMsg(r.error); return; }
          if (r.data && r.data.user) S.user = r.data.user;
          closeSheet(); S.flash = '비밀번호를 바꿨습니다. 다음 로그인부터 새 비밀번호를 쓰세요.'; render();
        }).catch(function (e) { btn.disabled = false; err.textContent = msg(e); });
      }
    },
      h('p', { class: 'muted small', text: '8자 이상으로 정해 주세요. 바꾼 비밀번호는 본인만 알게 됩니다.' }),
      field('새 비밀번호', p1), field('새 비밀번호 확인', p2),
      h('div', { class: 'form-actions' }, btn), err));
    p1.focus();
  }

  // ---------- 데이터 ----------
  function refresh() {
    if (S.loading || S.phase !== 'app') return;
    S.loading = true; render();
    Promise.all([
      sb.from('milestones').select('*').order('sort_order'),
      sb.from('tasks').select('*').order('id'),
      sb.from('requirements').select('*'),
      sb.from('artifacts').select('*').order('created_at', { ascending: false }),
      sb.from('approvals').select('*').order('created_at', { ascending: false }),
      sb.from('mailbox').select('*').order('created_at', { ascending: false }).limit(300),
      sb.from('activity_logs').select('*').order('id', { ascending: false }).limit(200)
    ]).then(function (rs) {
      S.loading = false;
      const bad = rs.filter(function (r) { return r.error; })[0];
      if (bad) { S.error = msg(bad.error); render(); return; }
      S.data = {
        milestones: rs[0].data, tasks: rs[1].data, requirements: rs[2].data, artifacts: rs[3].data,
        approvals: rs[4].data, mailbox: rs[5].data, logs: rs[6].data
      };
      S.error = null; S.loadedAt = Date.now(); render();
    }).catch(function (e) { S.loading = false; S.error = msg(e); render(); });
  }

  // ---------- 업무 탭 ----------
  function viewTasks(d) {
    const isOwner = S.role === 'owner';
    const active = d.milestones.filter(function (m) { return m.status === 'active'; })[0];
    const pending = d.approvals.filter(function (a) { return a.status === 'pending'; }).length;
    const blocked = d.tasks.filter(function (t) { return t.status === 'blocked'; }).length;
    const unread = d.mailbox.filter(function (m) { return m.recipient === S.role && !m.read_at; }).length;

    function stat(k, v, cls, onclick) {
      return h(onclick ? 'button' : 'div', { class: 'stat ' + (cls || ''), type: onclick ? 'button' : null, onclick: onclick },
        h('div', { class: 'k', text: k }), h('div', { class: 'v' + (typeof v === 'string' ? ' text' : ''), text: String(v) }));
    }
    const summary = h('div', { class: 'summary' },
      stat('현재 단계', active ? active.id + ' ' + active.title : '없음'),
      stat('승인 대기', pending, pending ? 'alert' : '', function () { S.tab = 'approvals'; render(); }),
      stat('막힘', blocked, blocked ? 'bad' : '', function () { S.fStatus = 'blocked'; S.fAssignee = 'all'; render(); }),
      stat('안 읽은 우편', unread, unread ? 'alert' : '', function () { S.tab = 'mail'; S.box = 'inbox'; render(); }));

    const next = h('div', { class: 'next' }, ['owner', 'gpt', 'claude'].map(function (who) {
      const t = d.tasks.filter(function (x) { return x.assignee === who && x.status !== 'done' && x.status !== 'verified'; }).sort(byNext)[0];
      return h('div', { class: 'card' },
        h('div', { class: 'who', text: WHO[who] + '의 다음 업무' }),
        t ? [h('div', { class: 't', text: t.id + ' ' + t.title }),
          h('div', { class: 'row small' }, st(t.status)),
          t.next_action ? h('div', { class: 'small muted pre', text: t.next_action }) : null]
          : h('div', { class: 'muted small', text: '등록된 업무 없음' }));
    }));

    const fA = select([['all', '담당 전체'], ['owner', '오너'], ['gpt', 'GPT'], ['claude', 'Claude']], S.fAssignee);
    fA.setAttribute('aria-label', '담당 필터');
    fA.addEventListener('change', function () { S.fAssignee = fA.value; render(); });
    const fS = select([['open', '끝나지 않은 업무'], ['all', '상태 전체']].concat(STATUS_ORDER.map(function (k) { return [k, STATUS[k].label]; })), S.fStatus);
    fS.setAttribute('aria-label', '상태 필터');
    fS.addEventListener('change', function () { S.fStatus = fS.value; render(); });

    const rows = d.tasks.filter(function (t) {
      if (S.fAssignee !== 'all' && t.assignee !== S.fAssignee) return false;
      if (S.fStatus === 'open') return t.status !== 'done' && t.status !== 'verified';
      return S.fStatus === 'all' || t.status === S.fStatus;
    });

    const list = rows.length ? rows.map(function (t) {
      const open = S.openTask === t.id;
      const row = h('button', {
        class: 'item', type: 'button', 'aria-expanded': open ? 'true' : 'false',
        onclick: function () { S.openTask = open ? null : t.id; render(); }
      },
        h('div', { class: 'title', text: t.id + ' ' + t.title }),
        h('div', { class: 'meta' }, st(t.status), chip(WHO[t.assignee] || t.assignee), chip('우선 ' + t.priority),
          t.milestone_id ? chip(t.milestone_id) : null, h('span', { text: '갱신 ' + when(t.updated_at) })),
        t.next_action ? h('div', { class: 'line' }, h('b', { text: '다음 ' }), t.next_action) : null,
        t.blocker ? h('div', { class: 'line block' }, h('b', { text: '막힘 ' }), t.blocker) : null);
      return open ? [row, taskDetail(d, t)] : row;
    }) : h('div', { class: 'notice', text: '조건에 맞는 업무가 없습니다.' });

    return [
      h('div', { class: 'section' }, summary),
      h('div', { class: 'section' }, h('h2', { text: '담당자별 다음 업무' }), next),
      h('div', { class: 'section' },
        h('div', { class: 'filters' }, fA, fS, h('span', { class: 'spacer grow' }),
          isOwner ? h('button', { class: 'btn primary', type: 'button', text: '업무 등록', onclick: taskForm }) : null),
        list,
        h('p', { class: 'muted small', text: '상태는 등록된 값입니다. "진행 중"이 지금 실제로 작업 중이라는 뜻은 아니니 갱신 시각을 함께 보세요.' }))
    ];
  }
  function taskDetail(d, t) {
    const reqs = d.requirements.filter(function (r) { return r.task_id === t.id; });
    const arts = d.artifacts.filter(function (a) { return a.task_id === t.id; });
    const apps = d.approvals.filter(function (a) { return a.task_id === t.id; });
    const logs = d.logs.filter(function (l) { return l.task_id === t.id; }).slice(0, 5);
    const dep = t.depends_on ? taskOf(t.depends_on) : null;
    return h('div', { class: 'detail' },
      h('h3', { text: '목적·범위' }), h('div', { class: 'pre', text: t.description || '적힌 내용 없음' }),
      h('h3', { text: '완료 기준' }), h('div', { class: 'pre', text: t.completion_criteria || '적힌 내용 없음' }),
      h('h3', { text: '선행 업무' }),
      dep ? h('div', { class: 'row' }, h('span', { text: dep.id + ' ' + dep.title }), st(dep.status)) : h('div', { class: 'muted', text: '없음' }),
      h('h3', { text: '요구사항 ' + reqs.length + '건' }),
      reqs.length ? reqs.map(function (r) {
        return h('div', { class: 'req ' + r.status },
          h('div', { class: 'row' }, h('b', { class: 'grow', text: r.requirement }), chip(REQ[r.status] || r.status)),
          h('div', { class: 'small muted pre', text: '수락 기준: ' + r.acceptance_criteria }),
          r.evidence ? h('div', { class: 'small pre' }, '근거: ', rich(r.evidence)) : null);
      }) : h('div', { class: 'muted', text: '없음' }),
      h('h3', { text: '산출물 ' + arts.length + '건' }),
      arts.length ? h('ul', null, arts.map(function (a) {
        return h('li', null, chip(ART[a.kind] || a.kind), ' ',
          h('a', { href: a.url, target: '_blank', rel: 'noopener noreferrer', text: a.title }),
          h('span', { class: 'muted small', text: ' · ' + (WHO[a.created_by] || a.created_by) + ' · ' + when(a.created_at) }));
      })) : h('div', { class: 'muted', text: '없음' }),
      apps.length ? [h('h3', { text: '승인 ' + apps.length + '건' }), h('ul', null, apps.map(function (a) {
        return h('li', null, chip(APPROVAL[a.status] || a.status), ' ' + a.title);
      }))] : null,
      h('h3', { text: '최근 변경' }),
      logs.length ? h('ul', null, logs.map(function (l) {
        const dt = l.details || {};
        const what = l.event === 'task_created' ? '등록'
          : l.event === 'task_updated' ? ((STATUS[dt.old_status] || {}).label || dt.old_status || '') + ' → ' + ((STATUS[dt.status] || {}).label || dt.status || '')
            : l.event === 'approval_resolved' ? '승인 처리: ' + (APPROVAL[dt.outcome] || dt.outcome || '') : l.event;
        return h('li', { class: 'small' }, when(l.created_at) + ' · ' + (WHO[l.actor] || l.actor) + ' · ' + what);
      })) : h('div', { class: 'muted', text: '없음' }));
  }
  function taskForm() {
    const d = S.data;
    const title = h('input', { type: 'text', maxlength: '200', required: true });
    const assignee = select([['claude', 'Claude'], ['gpt', 'GPT'], ['owner', '오너']], 'claude');
    const priority = select([['1', '1 (높음)'], ['2', '2 (보통)'], ['3', '3 (낮음)']], '2');
    const status = select([['backlog', '예정'], ['ready', '착수 가능']], 'backlog');
    const ms = select([['', '단계 없음']].concat(d.milestones.map(function (m) { return [m.id, m.id + ' ' + m.title]; })), '');
    const desc = h('textarea');
    const crit = h('textarea');
    const next = h('input', { type: 'text' });
    const err = h('p', { class: 'err', role: 'alert' });
    const btn = h('button', { class: 'btn primary', type: 'submit', text: '등록' });
    openSheet('업무 등록', h('form', {
      onsubmit: function (ev) {
        ev.preventDefault();
        if (!title.value.trim()) { err.textContent = '제목을 입력해 주세요.'; return; }
        btn.disabled = true; err.textContent = '';
        sb.from('tasks').insert({
          title: title.value.trim(), assignee: assignee.value, priority: Number(priority.value), status: status.value,
          milestone_id: ms.value || null, description: desc.value.trim(), completion_criteria: crit.value.trim(),
          next_action: next.value.trim(), updated_by: 'owner'
        }).select('id').then(function (r) {
          btn.disabled = false;
          if (r.error) { err.textContent = msg(r.error); return; }
          closeSheet(); S.openTask = r.data && r.data[0] ? r.data[0].id : null; S.fStatus = 'open'; S.fAssignee = 'all'; refresh();
        }).catch(function (e) { btn.disabled = false; err.textContent = msg(e); });
      }
    },
      field('제목', title), field('담당', assignee), field('우선순위', priority), field('상태', status), field('단계', ms),
      field('목적·범위', desc), field('완료 기준', crit), field('다음 행동', next),
      h('div', { class: 'form-actions' }, btn), err));
    title.focus();
  }

  // ---------- 우편함 탭 ----------
  function viewMail(d) {
    const isOwner = S.role === 'owner';
    const boxes = [['inbox', '받은'], ['sent', '보낸'], ['all', '전체']];
    const seg = h('div', { class: 'seg', role: 'group', 'aria-label': '우편 구분' }, boxes.map(function (b) {
      return h('button', { type: 'button', 'aria-pressed': S.box === b[0] ? 'true' : 'false', text: b[1], onclick: function () { S.box = b[0]; S.openMail = null; render(); } });
    }));
    const rows = d.mailbox.filter(function (m) {
      return S.box === 'all' || (S.box === 'inbox' ? m.recipient === S.role : m.sender === S.role);
    });
    const list = rows.length ? rows.map(function (m) {
      const open = S.openMail === m.id;
      const mine = m.recipient === S.role;
      const row = h('button', {
        class: 'item' + (mine && !m.read_at ? ' unread' : ''), type: 'button', 'aria-expanded': open ? 'true' : 'false',
        onclick: function () {
          S.openMail = open ? null : m.id; render();
          if (!open && mine && !m.read_at) markRead(m);
        }
      },
        h('div', { class: 'title', text: m.subject }),
        h('div', { class: 'meta' }, chip((WHO[m.sender] || m.sender) + ' → ' + (WHO[m.recipient] || m.recipient)), chip(KIND[m.kind] || m.kind),
          m.task_id ? chip(m.task_id) : null, h('span', { text: when(m.created_at) }),
          h('span', { text: m.read_at ? '읽음 ' + when(m.read_at) : '안 읽음' })));
      if (!open) return row;
      return [row, h('div', { class: 'detail' },
        h('div', { class: 'pre' }, rich(m.body)),
        m.task_id && taskOf(m.task_id) ? h('p', null, h('button', {
          class: 'btn small', type: 'button', text: '업무 ' + m.task_id + ' 보기',
          onclick: function () { S.tab = 'tasks'; S.openTask = m.task_id; S.fStatus = 'all'; S.fAssignee = 'all'; render(); }
        })) : null,
        h('p', { class: 'muted small', text: '우편 ID ' + m.id }))];
    }) : h('div', { class: 'notice', text: S.box === 'inbox' ? '받은 우편이 없습니다.' : S.box === 'sent' ? '보낸 우편이 없습니다.' : '우편이 없습니다.' });

    return h('div', { class: 'section' },
      h('div', { class: 'filters' }, seg, h('span', { class: 'spacer grow' }),
        isOwner ? h('button', { class: 'btn primary', type: 'button', text: '우편 쓰기', onclick: mailForm }) : null),
      list,
      h('p', { class: 'muted small', text: '우편을 등록해도 AI가 바로 움직이지는 않습니다. 각 AI는 작업을 시작할 때 자기 우편을 읽습니다. "읽음"은 받는 쪽이 실제로 열어 본 시각입니다.' }));
  }
  function markRead(m) {
    sb.from('mailbox').update({ read_at: new Date().toISOString() }).eq('id', m.id).is('read_at', null).select('id,read_at').then(function (r) {
      if (!r.error && r.data && r.data[0]) { m.read_at = r.data[0].read_at; render(); }
    }).catch(function () {});
  }
  function mailForm() {
    const d = S.data;
    const to = select([['claude', 'Claude'], ['gpt', 'GPT']], 'claude');
    const task = select([['', '관련 업무 없음']].concat(d.tasks.map(function (t) { return [t.id, t.id + ' ' + t.title]; })), S.openTask || '');
    const kind = select(Object.keys(KIND).map(function (k) { return [k, KIND[k]]; }), 'message');
    const subject = h('input', { type: 'text', maxlength: '200', required: true });
    const body = h('textarea', { required: true });
    const err = h('p', { class: 'err', role: 'alert' });
    const btn = h('button', { class: 'btn primary', type: 'submit', text: '보내기' });
    openSheet('우편 쓰기', h('form', {
      onsubmit: function (ev) {
        ev.preventDefault();
        if (!subject.value.trim() || !body.value.trim()) { err.textContent = '제목과 본문을 입력해 주세요.'; return; }
        btn.disabled = true; err.textContent = '';
        sb.from('mailbox').insert({
          sender: 'owner', recipient: to.value, task_id: task.value || null, kind: kind.value,
          subject: subject.value.trim(), body: body.value.trim()
        }).select('id').then(function (r) {
          btn.disabled = false;
          if (r.error) { err.textContent = msg(r.error); return; }
          closeSheet(); S.box = 'sent'; S.openMail = r.data && r.data[0] ? r.data[0].id : null; refresh();
        }).catch(function (e) { btn.disabled = false; err.textContent = msg(e); });
      }
    },
      field('받는 쪽', to), field('관련 업무', task), field('유형', kind), field('제목', subject), field('본문', body),
      h('div', { class: 'form-actions' }, btn), err));
    subject.focus();
  }

  // ---------- 승인 탭 ----------
  function viewApprovals(d) {
    const isOwner = S.role === 'owner';
    const pending = d.approvals.filter(function (a) { return a.status === 'pending'; });
    const resolved = d.approvals.filter(function (a) { return a.status !== 'pending'; }).slice(0, 10);

    function resolve(a, outcome) {
      const note = (S.notes[a.id] || '').trim();
      if (!note) { S.apprErr[a.id] = '이유를 적어 주세요. 승인일 때도 한 줄은 필요합니다.'; render(); return; }
      S.apprBusy = a.id; S.apprErr[a.id] = ''; render();
      sb.rpc('resolve_approval', { p_id: a.id, p_outcome: outcome, p_note: note }).then(function (r) {
        S.apprBusy = null;
        if (r.error) { S.apprErr[a.id] = msg(r.error); render(); return; }
        delete S.notes[a.id]; delete S.apprErr[a.id]; refresh();
      }).catch(function (e) { S.apprBusy = null; S.apprErr[a.id] = msg(e); render(); });
    }

    const cards = pending.length ? pending.map(function (a) {
      const t = taskOf(a.task_id);
      const arts = d.artifacts.filter(function (x) { return x.task_id === a.task_id; });
      const busy = S.apprBusy === a.id;
      const ta = h('textarea', { placeholder: '결정 이유 (필수)', 'aria-label': '결정 이유' });
      ta.value = S.notes[a.id] || '';
      ta.addEventListener('input', function () { S.notes[a.id] = ta.value; });
      return h('div', { class: 'card approval' },
        h('div', { class: 'title', text: a.title }),
        h('div', { class: 'row small muted' }, chip(a.task_id + (t ? ' ' + t.title : '')), chip('요청 ' + (WHO[a.requested_by] || a.requested_by)), h('span', { text: when(a.created_at) })),
        h('div', { class: 'label', text: '제안' }), h('div', { class: 'pre' }, rich(a.proposal)),
        a.options_summary ? [h('div', { class: 'label', text: '선택지' }), h('div', { class: 'pre' }, rich(a.options_summary))] : null,
        arts.length ? [h('div', { class: 'label', text: '근거·산출물' }), h('div', { class: 'small' }, arts.map(function (x) {
          return h('div', null, chip(ART[x.kind] || x.kind), ' ', h('a', { href: x.url, target: '_blank', rel: 'noopener noreferrer', text: x.title }));
        }))] : null,
        isOwner ? [ta,
          h('div', { class: 'actions' },
            h('button', { class: 'btn primary', type: 'button', disabled: busy, text: '승인', onclick: function () { resolve(a, 'approved'); } }),
            h('button', { class: 'btn warn', type: 'button', disabled: busy, text: '수정 요청', onclick: function () { resolve(a, 'changes_requested'); } }),
            h('button', { class: 'btn', type: 'button', disabled: busy, text: '보류', onclick: function () { resolve(a, 'deferred'); } })),
          h('p', { class: 'err', role: 'alert', text: S.apprErr[a.id] || '' })]
          : h('p', { class: 'muted small', text: '승인 처리는 오너만 할 수 있습니다.' }));
    }) : h('div', { class: 'notice', text: '승인 대기 없음' });

    return [
      h('div', { class: 'section' }, h('h2', { text: '승인 대기 ' + pending.length + '건' }), cards),
      resolved.length ? h('div', { class: 'section' }, h('h2', { text: '최근 처리' }), resolved.map(function (a) {
        return h('div', { class: 'card' },
          h('div', { class: 'row' }, h('b', { class: 'grow', text: a.title }), chip(APPROVAL[a.status] || a.status)),
          h('div', { class: 'small muted', text: a.task_id + ' · ' + when(a.resolved_at) }),
          a.resolution ? h('div', { class: 'small pre', text: a.resolution }) : null);
      })) : null,
      h('p', { class: 'muted small', text: '처리하면 결정 기록과 요청자에게 가는 우편이 함께 남습니다. 한 번 처리한 승인은 다시 처리할 수 없습니다.' })
    ];
  }

  // ---------- 틀 ----------
  function viewApp() {
    const d = S.data;
    const unread = d ? d.mailbox.filter(function (m) { return m.recipient === S.role && !m.read_at; }).length : 0;
    const pending = d ? d.approvals.filter(function (a) { return a.status === 'pending'; }).length : 0;
    function tab(id, label, n) {
      return h('button', { class: 'tab', type: 'button', role: 'tab', 'aria-selected': S.tab === id ? 'true' : 'false', onclick: function () { S.tab = id; S.flash = null; render(); } },
        label, n ? h('span', { class: 'badge', text: String(n) }) : null);
    }
    const top = h('header', { class: 'top' },
      h('div', { class: 'top-row' },
        h('div', { class: 'brand' }, 'HIKER STUDIO', h('small', { text: S.loadedAt ? '갱신 ' + when(S.loadedAt) : '' })),
        h('span', { class: 'spacer grow' }),
        chip(WHO[S.role] || S.role),
        h('button', { class: 'btn small', type: 'button', disabled: S.loading, text: S.loading ? '불러오는 중' : '새로 고침', onclick: refresh }),
        h('button', { class: 'btn small ghost', type: 'button', text: '로그아웃', onclick: leave })),
      h('nav', { class: 'tabs', role: 'tablist' }, tab('tasks', '업무', 0), tab('mail', '우편함', unread), tab('approvals', '승인', pending)));

    let body;
    if (S.error) {
      body = h('div', { class: 'section' }, h('div', { class: 'notice error' },
        h('div', { class: 'pre', text: '불러오지 못했습니다.\n' + S.error }),
        h('p', null, h('button', { class: 'btn small', type: 'button', text: '다시 시도', onclick: refresh }))));
    } else if (!d) {
      body = h('div', { class: 'section' }, h('div', { class: 'notice', text: '불러오는 중…' }));
    } else {
      body = S.tab === 'tasks' ? viewTasks(d) : S.tab === 'mail' ? viewMail(d) : viewApprovals(d);
    }
    const temp = S.user && S.user.user_metadata && S.user.user_metadata.temp_password === true;
    const bars = [
      temp ? h('div', { class: 'section' }, h('div', { class: 'notice warnbar' },
        h('div', { text: '임시 비밀번호로 로그인했습니다. 본인만 아는 비밀번호로 바꿔 주세요.' }),
        h('p', null, h('button', { class: 'btn small primary', type: 'button', text: '지금 바꾸기', onclick: passwordForm })))) : null,
      S.flash ? h('div', { class: 'section' }, h('div', { class: 'notice okbar', role: 'status', text: S.flash })) : null
    ];
    const foot = h('footer', { class: 'footer' },
      S.user && S.user.email ? S.user.email + ' · ' : '',
      h('button', { class: 'linkbtn', type: 'button', text: '비밀번호 변경', onclick: passwordForm }));
    return [top, h('main', null, bars, body), foot];
  }
  function render() {
    const view = S.phase === 'login' ? viewLogin()
      : S.phase === 'denied' ? viewDenied()
        : S.phase === 'app' ? viewApp()
          : h('p', { class: 'boot', text: '불러오는 중…' });
    root.replaceChildren();
    add(root, view);
  }

  // ---------- 시작 ----------
  sb.auth.onAuthStateChange(function (event) {
    if (event === 'SIGNED_OUT' && S.phase !== 'login') {
      closeSheet(); S.user = null; S.role = null; S.data = null; S.phase = 'login'; render();
    }
  });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && S.phase === 'app' && !document.getElementById('overlay') &&
      !document.activeElement.matches('textarea') && Date.now() - S.loadedAt > 60000) refresh();
  });
  sb.auth.getSession().then(function (r) {
    const session = r.data && r.data.session;
    if (session) enter(session.user); else { S.phase = 'login'; render(); }
  }).catch(function () { S.phase = 'login'; render(); });
})();
