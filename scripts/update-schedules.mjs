// 교회 Notion 원자료 → 앱 일정(주일·수요·금요·큐티) 자동 동기화
//
// 지금까지 자동으로 갱신되던 것은 '한 주간 예배 담당자'(leaders-update.js) 하나뿐이었고,
// 주일·수요·금요·큐티 일정은 data.js에 박힌 정적 스냅샷이라 날짜가 지나면 화면이 비었습니다.
// 이 스크립트는 기존 워크플로와 같은 NOTION_TOKEN으로 네 개 원본 페이지를 읽어
// schedules-auto.js 를 만들고, index.html이 data.js 다음에 그 파일을 불러와 최신 일정을 덮어씁니다.
//
// 실행:  NOTION_TOKEN=... node scripts/update-schedules.mjs
// 확인:  NOTION_TOKEN=... node scripts/update-schedules.mjs --inspect
//        (원본 페이지 구조와 표 머리글만 출력하고 파일은 만들지 않습니다. 처음 한 번 수동 실행으로 확인 권장)

import { writeFile } from 'node:fs/promises';
import process from 'node:process';

const token = process.env.NOTION_TOKEN;
if (!token) throw new Error('NOTION_TOKEN secret is missing.');

const OUT_FILE = 'schedules-auto.js';
const INSPECT = process.argv.includes('--inspect');

// 원본 페이지: 기존 update-weekly-schedule-notion.mjs와 같은 페이지입니다.
const SOURCES = {
  sun: { page: '2df5e604d8c6816481c6f31a7070a2d4', label: '주일예배' },
  wed: { page: '2e15e604d8c6802f8284dd7ccc553b4f', label: '수요예배 담당자' },
  fri: { page: '2e35e604d8c681df8d57cdbab62ed6ec', label: '금요성령집회' },
  qt: { page: '2df5e604d8c68153b64dc76accb69102', label: '매일의 향기(큐티)' }
};

// 앱에 넣을 날짜 범위(오늘 기준). 지난 일정은 화면에서 걸러지므로 여유 있게 두고,
// 너무 먼 과거·미래는 파일이 커지지 않도록 자릅니다.
const PAST_DAYS = 120;
const FUTURE_DAYS = 400;

const DOW = ['일', '월', '화', '수', '목', '금', '토'];

// ---------------------------------------------------------------------------
// Notion API
// ---------------------------------------------------------------------------

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function notion(path, options = {}) {
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetch(`https://api.notion.com/v1${path}`, {
      method: options.method || 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'Notion-Version': '2022-06-28',
        'Content-Type': 'application/json'
      },
      body: options.body ? JSON.stringify(options.body) : undefined
    });

    if (res.ok) {
      if (options.method === 'DELETE') return null;
      return res.json();
    }

    const body = await res.text();
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt === maxAttempts) {
      throw new Error(`Notion API ${res.status} ${path}: ${body}`);
    }
    const retryAfter = Number(res.headers.get('retry-after'));
    const delayMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1500 * attempt;
    console.log(`Notion API ${res.status}; retrying in ${delayMs}ms (${attempt}/${maxAttempts})`);
    await sleep(delayMs);
  }
}

async function getAllChildren(blockId) {
  const all = [];
  let cursor = '';
  do {
    const qs = new URLSearchParams({ page_size: '100' });
    if (cursor) qs.set('start_cursor', cursor);
    const data = await notion(`/blocks/${blockId}/children?${qs}`);
    all.push(...data.results.filter(Boolean));
    cursor = data.has_more ? data.next_cursor : '';
  } while (cursor);
  return all;
}

const cellText = cell => (cell || []).map(t => t.plain_text || '').join('').trim();

function blockText(block) {
  const body = block[block.type];
  if (!body || !body.rich_text) return '';
  return body.rich_text.map(t => t.plain_text || '').join('');
}

// 데이터베이스(표 대신 DB로 만든 경우)의 속성을 표 모양으로 바꿉니다.
function propertyText(property) {
  if (!property) return '';
  const rich = property.title || property.rich_text;
  if (Array.isArray(rich)) return rich.map(t => t.plain_text || '').join('').trim();
  if (property.type === 'date' || property.date) {
    const date = property.date;
    if (!date || !date.start) return '';
    const [year, month, day] = date.start.slice(0, 10).split('-').map(Number);
    return `${month}/${day}(${DOW[new Date(Date.UTC(year, month - 1, day)).getUTCDay()]})`;
  }
  if (property.type === 'select' || property.select) return property.select ? property.select.name : '';
  if (property.type === 'multi_select' || property.multi_select) return (property.multi_select || []).map(v => v.name).join(', ');
  if (property.type === 'number' || typeof property.number === 'number') return property.number === null ? '' : String(property.number);
  return '';
}

async function databaseRows(databaseId) {
  const pages = [];
  let cursor = '';
  do {
    const body = { page_size: 100 };
    if (cursor) body.start_cursor = cursor;
    const data = await notion(`/databases/${databaseId}/query`, { method: 'POST', body });
    pages.push(...(data.results || []));
    cursor = data.has_more ? data.next_cursor : '';
  } while (cursor);
  if (!pages.length) return [];

  const header = Object.keys(pages[0].properties || {});
  const rows = pages.map(page => header.map(name => propertyText((page.properties || {})[name])));
  return [header, ...rows];
}

// 표(table)를 모두 모읍니다. 컬럼 레이아웃·토글 안에 든 표도 포함하고,
// 큐티 페이지처럼 월별 하위 페이지로 나뉜 경우를 위해 하위 페이지(depth)까지 들어갑니다.
// 어떤 블록 종류가 있는지 세어 두면, 표를 못 찾았을 때 원인을 로그로 바로 알 수 있습니다.
const blockTypeCounts = {};
function countBlockType(type) {
  blockTypeCounts[type] = (blockTypeCounts[type] || 0) + 1;
}

// 하위 페이지 제목을 모아 둔다. (원본 구조를 로그로 확인하기 위한 진단용)
const childPageTitles = [];

async function collectTables(blockId, { depth = 0, maxDepth = 0, out = [] } = {}) {
  const children = await getAllChildren(blockId);
  for (const block of children) {
    countBlockType(block.type);
    if (block.type === 'table') {
      const rows = await getAllChildren(block.id);
      out.push(rows.filter(r => r.type === 'table_row').map(r => r.table_row.cells.map(cellText)));
      continue;
    }
    if (block.type === 'synced_block') {
      const target = (block.synced_block && block.synced_block.synced_from && block.synced_block.synced_from.block_id) || block.id;
      await collectTables(target, { depth, maxDepth, out });
      continue;
    }
    if (block.type === 'column_list' || block.type === 'column' || block.type === 'toggle') {
      await collectTables(block.id, { depth, maxDepth, out });
      continue;
    }
    if (block.type === 'child_database') {
      const rows = await databaseRows(block.id);
      if (rows.length) out.push(rows);
      continue;
    }
    if (block.type === 'child_page' && depth < maxDepth) {
      const title = block.child_page && block.child_page.title ? block.child_page.title : '';
      // '이전·지난·과거' 기록용 하위 페이지는 지금 쓰는 일정 원본이 아닙니다.
      // (예: 「주일 성경 본문, 제목(이전)」 표는 날짜가 실제 주일과 어긋나 현재 표를 덮어쓸 수 있습니다.)
      if (/이전|지난|과거/.test(title)) continue;
      childPageTitles.push(title || block.id);
      await collectTables(block.id, { depth: depth + 1, maxDepth, out });
    }
  }
  return out;
}

async function collectTextLines(blockId, { depth = 0, maxDepth = 0, out = [] } = {}) {
  const children = await getAllChildren(blockId);
  for (const block of children) {
    if (['paragraph', 'bulleted_list_item', 'numbered_list_item', 'quote', 'heading_1', 'heading_2', 'heading_3', 'code'].includes(block.type)) {
      const text = blockText(block).trim();
      if (text) out.push(text);
      continue;
    }
    if (block.type === 'synced_block') {
      const target = (block.synced_block && block.synced_block.synced_from && block.synced_block.synced_from.block_id) || block.id;
      await collectTextLines(target, { depth, maxDepth, out });
      continue;
    }
    if (block.type === 'column_list' || block.type === 'column' || block.type === 'toggle') {
      await collectTextLines(block.id, { depth, maxDepth, out });
      continue;
    }
    if (block.type === 'child_page' && depth < maxDepth) {
      await collectTextLines(block.id, { depth: depth + 1, maxDepth, out });
    }
  }
  return out;
}

// 공유된 페이지/DB를 제목으로 찾습니다. (진단용)
async function searchShared(query) {
  try {
    const data = await notion('/search', { method: 'POST', body: { query, page_size: 20 } });
    return (data.results || []).map(result => {
      const props = result.properties || {};
      const titleProp = Object.values(props).find(value => value && value.type === 'title');
      const title = titleProp && Array.isArray(titleProp.title)
        ? titleProp.title.map(t => t.plain_text || '').join('')
        : (Array.isArray(result.title) ? result.title.map(t => t.plain_text || '').join('') : '');
      return { id: result.id, title: title.trim(), type: result.object };
    });
  } catch (error) {
    console.warn(`(검색 실패: ${query}) ${error.message}`);
    return [];
  }
}

async function pageTitle(pageId) {
  try {
    const page = await notion(`/pages/${pageId}`);
    const props = page.properties || {};
    for (const value of Object.values(props)) {
      if (value && value.type === 'title') return value.title.map(t => t.plain_text || '').join('').trim();
    }
  } catch (error) {
    console.warn(`(페이지 제목을 읽지 못했습니다: ${pageId}) ${error.message}`);
  }
  return '';
}

// 어떤 페이지의 부모와 그 부모의 하위 페이지 제목을 봅니다. (큐티 원본 구조 진단용)
async function describeParent(pageId) {
  try {
    const page = await notion(`/pages/${pageId}`);
    const parent = page.parent || {};
    const parentId = parent.page_id || parent.database_id || '';
    let parentTitle = '';
    let siblings = [];
    if (parentId) {
      parentTitle = await pageTitle(parentId);
      if (parent.type === 'page_id') {
        const children = await getAllChildren(parentId);
        siblings = children
          .filter(block => block.type === 'child_page')
          .map(block => (block.child_page && block.child_page.title) || block.id);
      }
    }
    return { type: parent.type, parentId, parentTitle, siblings };
  } catch (error) {
    return { error: String(error.message || error) };
  }
}

// ---------------------------------------------------------------------------
// 열 이름표: 실제 노션 표의 머리글을 보고 열 위치를 스스로 찾습니다.
// 머리글이 없는 표는 지금까지 동작하던 열 순서(fallback)로 읽습니다.
// ---------------------------------------------------------------------------

const COLUMN_SPECS = {
  sun: {
    // 주일예배는 일요일. 연도가 없는 날짜를 읽을 때 요일을 함께 맞춰 봅니다.
    expectedDow: 0,
    date: ['날짜', '일자', '예배일', '주일'],
    targets: [
      { target: 'staff', key: '1부 사회', aliases: ['1부사회', '1부 사회자', '1부사회자'] },
      { target: 'staff', key: '2부 사회', aliases: ['2부사회', '2부 사회자', '2부사회자'] },
      { target: 'staff', key: '3부 사회', aliases: ['3부사회', '3부 사회자', '3부사회자'] },
      { target: 'staff', key: '1부 PD', aliases: ['1부pd', '1부피디'] },
      { target: 'staff', key: '2부 PD', aliases: ['2부pd', '2부피디'] },
      { target: 'staff', key: '3부 PD', aliases: ['3부pd', '3부피디'] },
      { target: 'staff', key: '1부 자막', aliases: ['1부자막'] },
      { target: 'staff', key: '2부 자막', aliases: ['2부자막'] },
      { target: 'staff', key: '3부 자막', aliases: ['3부자막'] },
      { target: 'staff', key: '1부 찬양', aliases: ['1부찬양'] },
      { target: 'staff', key: '2부 찬양', aliases: ['2부찬양'] },
      // 아래 항목은 mapColumns가 spec.targets만 훑기 때문에 target:'field'로 targets 안에 있어야 읽힙니다.
      // (예전에는 targets 밖의 fields 배열에 있어 본문·제목 열을 하나도 찾지 못했습니다.)
      { target: 'field', key: 'passage', aliases: ['본문', '성경본문', '본문말씀'] },
      { target: 'field', key: 'title', aliases: ['제목', '설교제목'] },
      { target: 'field', key: 'preacher', aliases: ['설교', '설교자', '강사'] },
      { target: 'field', key: 'week', aliases: ['주차', '주'] }
    ],
    fallback: {
      // 기존 buildSun()이 쓰던 열 순서: 날짜, 1부사회, 2부사회, 3부사회, (빈칸), 1부PD, 1부자막, (빈칸), 2부PD
      staff: { '1부 사회': 1, '2부 사회': 2, '3부 사회': 3, '1부 PD': 5, '1부 자막': 6, '2부 PD': 8 },
      minColumns: 7,
      // 같은 페이지의 '열방예배' 표 등 다른 표를 잘못 읽지 않도록 거르는 표시
      excludeWords: ['열방', '특순', '송출', '영상']
    }
  },

  wed: {
    expectedDow: 3,
    date: ['날짜', '일자', '예배일'],
    targets: [
      { target: 'field', key: 'preacher', aliases: ['설교', '설교자'] },
      { target: 'field', key: 'worship', aliases: ['찬양'] },
      { target: 'field', key: 'sound', aliases: ['음향'] },
      { target: 'field', key: 'pd', aliases: ['pd', '피디'] },
      { target: 'field', key: 'subject', aliases: ['본문', '제목', '주제', '강의제목'] },
      { target: 'field', key: 'lec', aliases: ['강', '강의', '회차', '과'] }
    ],
    fallback: {
      // 기존 buildWed()가 쓰던 열 순서: 날짜, 설교, 찬양, 음향, PD
      fields: { preacher: 1, worship: 2, sound: 3, pd: 4 },
      minColumns: 5,
      excludeWords: []
    }
  },

  fri: {
    expectedDow: 5,
    date: ['날짜', '일자', '집회일'],
    targets: [
      { target: 'field', key: 'worship', aliases: ['찬양'] },
      { target: 'field', key: 'pd', aliases: ['pd', '피디'] },
      { target: 'field', key: 'caption', aliases: ['자막'] },
      { target: 'field', key: 'prayer', aliases: ['기도용사', '기도'] },
      { target: 'field', key: 'passage', aliases: ['본문', '성경본문', '본문말씀'] },
      { target: 'field', key: 'title', aliases: ['제목', '주제'] },
      { target: 'field', key: 'preacher', aliases: ['강사', '설교', '설교자'] }
    ],
    fallback: {
      // 기존 buildFri()가 쓰던 열 순서: 날짜, 찬양, PD, 자막, 기도용사
      fields: { worship: 1, pd: 2, caption: 3, prayer: 4 },
      minColumns: 5,
      excludeWords: []
    }
  },

  qt: {
    expectedDow: -1,
    date: ['날짜', '일자', '날'],
    targets: [
      { target: 'field', key: 'passage', aliases: ['본문', '말씀', '성경본문', '본문말씀'] },
      { target: 'field', key: 'title', aliases: ['제목', '주제'] }
    ],
    fallback: {
      // 머리글 없는 표: 날짜, 본문, (제목)
      fields: { passage: 1, title: 2 },
      minColumns: 2,
      excludeWords: []
    }
  }
};

function norm(text) {
  return String(text || '')
    .replace(/\([^)]*\)/g, '')
    .replace(/[\s_·.\-–—:：]/g, '')
    .toLowerCase();
}

function mapColumns(headerRow, spec) {
  const mapping = { date: -1, staff: {}, fields: {}, hits: 0 };
  (headerRow || []).forEach((raw, index) => {
    const value = norm(raw);
    if (!value) return;
    if (mapping.date < 0 && spec.date.some(alias => value === norm(alias) || value.includes(norm(alias)))) {
      mapping.date = index;
      mapping.hits++;
      return;
    }
    for (const item of spec.targets) {
      if (!item.aliases.some(alias => value === norm(alias))) continue;
      if (item.target === 'staff') {
        if (mapping.staff[item.key] === undefined) mapping.staff[item.key] = index;
      } else if (mapping.fields[item.key] === undefined) {
        mapping.fields[item.key] = index;
      }
      mapping.hits++;
      return;
    }
  });
  return mapping;
}

function looksExcluded(rows, excludeWords) {
  if (!excludeWords || !excludeWords.length) return false;
  const head = rows.slice(0, 2).flat().join(' ');
  return excludeWords.some(word => head.includes(word));
}

function fallbackMapping(spec) {
  const fallback = spec.fallback;
  const mapping = { date: 0, staff: Object.assign({}, fallback.staff || {}), fields: Object.assign({}, fallback.fields || {}), hits: 0 };
  return mapping;
}

// ---------------------------------------------------------------------------
// 날짜·값 정리
// ---------------------------------------------------------------------------

function kstToday() {
  const now = new Date();
  const kst = new Date(now.getTime() + 9 * 3600 * 1000);
  return new Date(Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate()));
}

const TODAY = kstToday();

// "11/30(일)", "11/30", "2026-11-30", "11월 30일" 등을 YYYY-MM-DD로.
// 연도가 없으면 오늘과 가장 가까운 해를 고르되, 요일 표기가 있으면 요일까지 맞는 해를 씁니다.
// "11/30(일)", "11/30", "2026-11-30", "11월 30일" 등을 날짜 후보들로 돌려줍니다.
// 연도가 없으면 지난해·올해·내년이 모두 후보가 되고, 표 단위로 연도를 정할 때 쓰입니다.
function dateCandidates(text, ref = TODAY) {
  const raw = String(text || '').trim();
  if (!raw) return [];
  const match = raw.match(/(?:(\d{4})\s*[.\-/년]\s*)?(\d{1,2})\s*[.\-/월]\s*(\d{1,2})/);
  if (!match) return [];

  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return [];

  const explicitYear = match[1] ? Number(match[1]) : 0;
  const dowMatch = raw.match(/\(\s*([일월화수목금토])\s*\)/);
  const wantDow = dowMatch ? DOW.indexOf(dowMatch[1]) : -1;

  const years = explicitYear ? [explicitYear] : [ref.getUTCFullYear() - 1, ref.getUTCFullYear(), ref.getUTCFullYear() + 1];
  const out = [];
  for (const year of years) {
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) continue;
    const diffDays = Math.round((date.getTime() - ref.getTime()) / 86400000);
    out.push({
      date: date.toISOString().slice(0, 10),
      year,
      dow: date.getUTCDay(),
      dowOk: wantDow < 0 || date.getUTCDay() === wantDow,
      diffDays
    });
  }
  return out;
}

// "11/30(일)", "11/30", "2026-11-30", "11월 30일" 등을 YYYY-MM-DD로.
// 연도가 없으면 그 예배의 요일(주일=일, 수요=수, 금요=금)이 맞는 해를 먼저 고릅니다.
// (2026년 봄 기록이 2027년 일정으로 둔갑하는 것을 막고, 연말~연초에 걸친 표도 제대로 읽습니다.)
function parseDateCell(text, ref = TODAY, expectedDow = -1) {
  const candidates = dateCandidates(text, ref);
  if (!candidates.length) return null;

  const inWindow = candidate => candidate.diffDays >= -PAST_DAYS && candidate.diffDays <= FUTURE_DAYS;

  // 표에 적힌 연도가 잘못되어(예: 2027년 일정을 2026년으로 적음) 그 해가 표시 범위 밖이고
  // 요일도 예배 요일과 맞지 않으면, 요일이 맞는 다른 해를 후보로 더합니다.
  // (주일 표의 2026-01-03은 토요일이지만 2027-01-03은 주일입니다.)
  if (expectedDow >= 0 && !candidates.some(candidate => inWindow(candidate) && candidate.dow === expectedDow)) {
    const match = String(text || '').trim().match(/(?:(\d{4})\s*[.\-/년]\s*)?(\d{1,2})\s*[.\-/월]\s*(\d{1,2})/);
    if (match) {
      const month = Number(match[2]);
      const day = Number(match[3]);
      for (let year = ref.getUTCFullYear() - 1; year <= ref.getUTCFullYear() + 2; year++) {
        const date = new Date(Date.UTC(year, month - 1, day));
        if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) continue;
        if (date.getUTCDay() !== expectedDow) continue;
        const iso = date.toISOString().slice(0, 10);
        const diffDays = Math.round((date.getTime() - ref.getTime()) / 86400000);
        if (diffDays < -PAST_DAYS || diffDays > FUTURE_DAYS) continue;
        if (candidates.some(candidate => candidate.date === iso)) continue;
        candidates.push({ date: iso, year, dow: expectedDow, dowOk: true, diffDays });
      }
    }
  }
  let pool = candidates;
  if (expectedDow >= 0) {
    const dowMatch = candidates.filter(candidate => candidate.dow === expectedDow);
    if (dowMatch.length) pool = dowMatch;
  }

  const best = pool
    .map(candidate => ({
      candidate,
      score: (inWindow(candidate) ? 100 : 0) + (candidate.dowOk ? 10 : 0) - Math.abs(candidate.diffDays) / 1000
    }))
    .sort((a, b) => b.score - a.score)[0]
    .candidate;

  return { date: best.date, diffDays: best.diffDays };
}

function cleanName(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .replace(/^[-–—·ㆍ,]+|[-–—·ㆍ,]+$/g, '')
    .trim();
}

function prayerList(value) {
  return String(value || '')
    .split(/[,\n/·ㆍ、\s]+/)
    .map(cleanName)
    .filter(name => name && name !== '-' && name !== '·');
}

function positiveInt(value) {
  const match = String(value || '').match(/\d+/);
  return match ? Number(match[0]) : 0;
}

// ---------------------------------------------------------------------------
// 표 → 앱 데이터
// ---------------------------------------------------------------------------

function buildItem(section, mapping, row) {
  const dateText = row[mapping.date];
  const spec = COLUMN_SPECS[section];
  const parsed = parseDateCell(dateText, TODAY, spec && typeof spec.expectedDow === 'number' ? spec.expectedDow : -1);
  if (!parsed) return null;
  if (parsed.diffDays < -PAST_DAYS || parsed.diffDays > FUTURE_DAYS) return null;

  const item = { date: parsed.date };
  let filled = 0;

  for (const [key, index] of Object.entries(mapping.staff || {})) {
    const name = cleanName(row[index]);
    if (!name) continue;
    item.staff = item.staff || {};
    item.staff[key] = name;
    filled++;
  }

  for (const [key, index] of Object.entries(mapping.fields || {})) {
    const raw = cleanName(row[index]);
    if (!raw) continue;
    if (key === 'prayer') {
      const names = prayerList(raw);
      if (names.length) {
        item.prayer = names;
        filled++;
      }
    } else if (key === 'lec' || key === 'week') {
      const number = positiveInt(raw);
      if (number) {
        item[key] = number;
        filled++;
      }
    } else {
      item[key] = raw;
      filled++;
    }
  }

  return filled ? item : null;
}

function itemsFromTables(section, tables) {
  const spec = COLUMN_SPECS[section];
  const items = new Map();

  // 1단계: 머리글이 있는 표를 먼저 찾습니다. (예: 주일 페이지에서 '열방예배' 표와 구분)
  const headerMatches = [];
  for (const rows of tables) {
    if (!rows.length) continue;
    for (let r = 0; r < Math.min(rows.length, 3); r++) {
      const mapping = mapColumns(rows[r], spec);
      const isHeader = (mapping.hits >= 2 && mapping.date >= 0) || mapping.hits >= 3;
      if (!isHeader) continue;
      headerMatches.push({ rows, mapping, headerRow: r });
      break;
    }
  }

  if (headerMatches.length) {
    headerMatches.forEach(({ rows, mapping, headerRow }, index) => {
      const staffKeys = Object.keys(mapping.staff);
      const fieldKeys = Object.keys(mapping.fields);
      console.log(`  · ${section} 표 ${index + 1}: 머리글 ${headerRow + 1}행 · 날짜 ${mapping.date}열 · 담당 [${staffKeys.join(', ')}] · 항목 [${fieldKeys.join(', ')}]`);
      console.log(`    머리글 값: ${JSON.stringify((rows[headerRow] || []).slice(0, 14))}`);
      for (let r = headerRow + 1; r < rows.length; r++) {
        const item = buildItem(section, mapping, rows[r]);
        if (item) items.set(item.date, Object.assign(items.get(item.date) || {}, item));
      }
    });
    return [...items.values()].sort((a, b) => a.date.localeCompare(b.date));
  }

  // 2단계: 머리글이 하나도 없으면 기존에 동작하던 열 순서로 읽습니다.
  // 머리글이 없으면 어느 열이 무엇인지 확인할 수 없으므로, 일정이 나온 첫 표만 사용합니다.
  const { minColumns, excludeWords } = spec.fallback;
  for (const rows of tables) {
    if (!rows.length) continue;
    if ((rows[0] || []).length < minColumns) continue;
    if (looksExcluded(rows, excludeWords)) continue;
    console.log(`  · ${section} 표: 머리글이 없어 기존 열 순서로 읽습니다.`);
    const mapping = fallbackMapping(spec);
    for (const row of rows) {
      const item = buildItem(section, mapping, row);
      if (item) items.set(item.date, Object.assign(items.get(item.date) || {}, item));
    }
    if (items.size) break;
  }
  return [...items.values()].sort((a, b) => a.date.localeCompare(b.date));
}

// 본문 모양(예: 「시 135:1~12」, 「대상 1~3장」, 「고전 11:1~16」)인지 확인하는 규칙
// 장·절 표시(':')나 '장/편/절'이 없으면 본문으로 보지 않습니다.
// ("천성진 11" 같은 인도자 목록 줄을 본문으로 잘못 읽던 문제를 막습니다.)
const PASSAGE_RE = /^(?:[1-3]\s*)?[가-힣]{1,4}\s*\d+(?:\s*[:：]\s*\d+)?(?:\s*[~–—-]\s*\d+(?:\s*[:：]\s*\d+)?)?(?:\s*[장편])?/;

function looksLikePassage(text) {
  const value = String(text || '').trim();
  if (!value) return false;
  if (/[\n\r]/.test(value)) return false;
  if (!/[:：장편절]/.test(value)) return false;
  return PASSAGE_RE.test(value);
}

// 한 줄 텍스트로 적힌 큐티 일정("11/27(금) 시 120:1~7 제목")을 읽습니다.
function itemsFromLines(lines) {
  const items = new Map();
  for (const line of lines) {
    const text = line.trim();
    const datePart = text.match(/^(\d{1,2})\s*[/.월]\s*(\d{1,2})\s*(?:\(([일월화수목금토])\))?/);
    if (!datePart) continue;
    const rest = text.slice(datePart[0].length).replace(/^[\s|,\-–—:：·]+/, '');
    if (!rest) continue;

    const passageMatch = rest.match(PASSAGE_RE);
    const passage = passageMatch && looksLikePassage(passageMatch[0]) ? passageMatch[0].trim() : '';
    const title = passageMatch ? rest.slice(passageMatch[0].length).replace(/^[\s|,\-–—:：·]+/, '').trim() : rest;

    const parsed = parseDateCell(`${datePart[1]}/${datePart[2]}${datePart[3] ? `(${datePart[3]})` : ''}`);
    if (!parsed) continue;
    if (parsed.diffDays < -PAST_DAYS || parsed.diffDays > FUTURE_DAYS) continue;
    // 본문처럼 보이는 부분이 없으면(공지·메모 문장) 큐티 일정으로 보지 않습니다.
    if (!passage) continue;

    const item = { date: parsed.date, passage };
    if (title) item.title = title;
    items.set(item.date, Object.assign(items.get(item.date) || {}, item));
  }
  return [...items.values()].sort((a, b) => a.date.localeCompare(b.date));
}

// "11월: 시편 120–134편" 같은 월 요약 줄
function monthsFromLines(lines) {
  const months = {};
  for (const line of lines) {
    const match = line.trim().match(/^(\d{1,2})\s*월\s*[:：]\s*(.+)$/);
    if (match) {
      const month = Number(match[1]);
      if (month >= 1 && month <= 12) months[month] = match[2].trim();
      continue;
    }
    // 「2026년 12월 (고린도후서 6~13장, 미가, 성탄절 QT)」 형태
    const yearly = line.trim().match(/^(\d{4})\s*년\s*(\d{1,2})\s*월\s*[\(（]\s*(.+?)\s*[\)）]?\s*$/);
    if (yearly) {
      const month = Number(yearly[2]);
      if (month >= 1 && month <= 12) months[month] = yearly[3].trim();
    }
  }
  return months;
}

// ---------------------------------------------------------------------------
// 큐티 달력 표
//
// 「생명의삶 본문」의 표는 달력 모양입니다.
//   요일 | 주 | 월 | 화 | 수 | 목 | 금 | 토
//   일 본문 | 1 몬 1:1~14 | 2 몬 1:15~25 | ...     ← 칸마다 "날짜 본문"
//   제목   |            | 복음 안에서는 ...       ← 같은 열의 제목
// 달 번호는 표 앞의 「2026년 11월 (...)」 줄에서 가져옵니다.
// ---------------------------------------------------------------------------

const QT_DAY_PREFIXES = ['성탄절 QT', '성탄절', '부활절 QT', '부활절', '송구영신 QT'];

function qtMonthHeadline(line) {
  const match = String(line || '').trim().match(/^(\d{4})\s*년\s*(\d{1,2})\s*월/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) return null;
  return { year, month };
}

function isQtCalendarTable(rows) {
  const head = (rows[0] || []).map(cell => String(cell || '').replace(/\s/g, ''));
  return head.includes('요일') && head.includes('토');
}

function parseQtCalendarTable(rows, year, month, label) {
  const items = [];

  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    const rowLabel = String(row[0] || '').replace(/\s/g, '');
    if (!rowLabel.includes('본문')) continue;
    const next = rows[r + 1];
    const titleRow = next && String(next[0] || '').includes('제목') ? next : null;

    for (let c = 1; c < row.length; c++) {
      const cell = String(row[c] || '').trim();
      if (!cell) continue;
      const match = cell.match(/^(\d{1,2})\s*(.*)$/);
      if (!match) continue;
      const day = Number(match[1]);
      let passage = match[2].trim();
      for (const prefix of QT_DAY_PREFIXES) {
        if (passage.startsWith(prefix)) passage = passage.slice(prefix.length).trim();
      }
      if (day < 1 || day > 31 || !passage) continue;
      const date = new Date(Date.UTC(year, month - 1, day));
      if (date.getUTCMonth() !== month - 1) continue;
      const item = { date: date.toISOString().slice(0, 10), passage };
      const title = titleRow ? cleanName(titleRow[c]) : '';
      if (title) item.title = title;
      items.push(item);
    }
  }
  return items;
}

function itemsFromCalendarTables(tables, monthHeadlines) {
  const items = [];
  let index = 0;
  for (const rows of tables) {
    if (!isQtCalendarTable(rows)) continue;
    const headline = monthHeadlines[index];
    index++;
    if (!headline) {
      console.log('    ! 달력 표에 해당하는 월 줄을 찾지 못했습니다.');
      continue;
    }
    const parsed = parseQtCalendarTable(rows, headline.year, headline.month, `${headline.year}년 ${headline.month}월`);
    console.log(`    · ${headline.year}년 ${headline.month}월 달력 표: ${parsed.length}건`);
    items.push(...parsed);
  }
  return items;
}

// ---------------------------------------------------------------------------
// 출력 파일
// ---------------------------------------------------------------------------

function serialize(value, indent = 2) {
  return JSON.stringify(value, null, indent);
}

function buildFile({ sunday, wednesday, friday, qt, qtMonths }) {
  const counts = `주일 ${sunday.length} · 수요 ${wednesday.length} · 금요 ${friday.length} · 큐티 ${qt.length}`;
  const monthKeys = Object.keys(qtMonths);
  const monthsBlock = monthKeys.length
    ? `  churchData.qt.months = Object.assign({}, churchData.qt.months || {}, ${serialize(qtMonths).replace(/\n/g, '\n  ')});\n`
    : '';

  return `// ⚠️ 자동 생성 파일입니다. 직접 고치지 마세요. (수정은 scripts/update-schedules.mjs 또는 Notion 원본에서)
// 원본: 교회 Notion 「주일예배」 「수요예배 담당자」 「금요성령집회」 「생명의삶 본문」
// 건수: ${counts}  (같은 내용이면 파일이 그대로라 커밋되지 않습니다)
// GitHub Actions(.github/workflows/update-weekly-leaders.yml)가 매주 토요일 아침(KST)에 다시 만듭니다.
// data.js의 스냅샷 위에 최신 일정만 덮어쓰고, 노션이 준 값이 없는 항목은 기존 값을 그대로 둡니다.

(function () {
  if (typeof churchData === 'undefined') return;

  function mergeByDate(list, incoming) {
    if (!Array.isArray(list) || !Array.isArray(incoming) || !incoming.length) return;
    incoming.forEach(function (item) {
      var found = list.find(function (existing) { return existing.date === item.date; });
      if (!found) {
        list.push(item);
        return;
      }
      Object.keys(item).forEach(function (key) {
        var value = item[key];
        if (value === undefined || value === null) return;
        if (typeof value === 'string' && !value.trim()) return;
        if (Array.isArray(value) && !value.length) return;
        if (key === 'staff') {
          found.staff = Object.assign({}, found.staff || {}, value);
          return;
        }
        found[key] = value;
      });
    });
    list.sort(function (a, b) { return a.date.localeCompare(b.date); });
  }

  mergeByDate(churchData.sunday && churchData.sunday.items, ${serialize(sunday)});

  mergeByDate(churchData.wednesday && churchData.wednesday.items, ${serialize(wednesday)});

  mergeByDate(churchData.friday && churchData.friday.items, ${serialize(friday)});

  mergeByDate(churchData.qt && churchData.qt.items, ${serialize(qt)});

  if (churchData.qt && churchData.qt.items && churchData.qt.items.length) {
${monthsBlock}    // 배지 문구는 앞으로 남은 일정 기준으로 계산합니다. (지난 본문이 범위를 넓히지 않도록)
    var pad = function (n) { return (n < 10 ? '0' : '') + n; };
    var now = new Date();
    var todayStr = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
    var upcoming = churchData.qt.items.filter(function (item) { return item.date >= todayStr; });
    var basis = upcoming.length ? upcoming : churchData.qt.items;
    basis.sort(function (a, b) { return a.date.localeCompare(b.date); });
    var first = Number(basis[0].date.slice(5, 7));
    var last = Number(basis[basis.length - 1].date.slice(5, 7));
    churchData.qt.subtitle = first === last ? first + '월 큐티 일정' : first + '–' + last + '월 큐티 일정';
  }
})();
`;
}

// ---------------------------------------------------------------------------
// 실행
// ---------------------------------------------------------------------------

async function readSource(key) {
  const source = SOURCES[key];
  const maxDepth = key === 'qt' ? 2 : 1;
  childPageTitles.length = 0;
  const tables = await collectTables(source.page, { maxDepth });
  const lines = await collectTextLines(source.page, { maxDepth });
  return { source, tables, lines, childPageTitles: [...childPageTitles] };
}

const report = [];
const sources = {};
for (const key of Object.keys(SOURCES)) {
  if (key === 'qt') continue; // 큐티는 월별 페이지에서 따로 읽습니다.
  sources[key] = await readSource(key);
  report.push(`- ${SOURCES[key].label}: 표 ${sources[key].tables.length}개, 텍스트 줄 ${sources[key].lines.length}개`);
}

// ---------------------------------------------------------------------------
// 큐티 본문: 「생명의삶 본문(YYYY년 M월까지)」 페이지
//
// 「매일의 향기」 아님: 실제 큐티 본문은 「생명의삶 본문」 페이지(와 그 하위 월별 페이지)에 있습니다.
// 페이지 제목에 적힌 ‘~월까지’가 가장 늦은 페이지를 골라 읽으므로, 새 페이지가 생겨도 따라갑니다.
// ---------------------------------------------------------------------------

async function resolveQtPages() {
  const candidates = (await searchShared('생명의삶 본문')).filter(result => /생명의삶\s*본문/.test(result.title));
  if (!candidates.length) {
    console.log('  (「생명의삶 본문」 페이지를 찾지 못했습니다)');
    return [];
  }
  const scored = candidates.map(result => {
    const end = result.title.match(/(\d{4})\s*년\s*(\d{1,2})\s*월\s*까지/);
    const endScore = end ? Number(end[1]) * 12 + Number(end[2]) : 0;
    return { ...result, endScore };
  }).sort((a, b) => b.endScore - a.endScore);
  const pages = [scored[0]];
  console.log(`  · 큐티 원본으로 사용: ${scored[0].title} (${scored[0].id})`);
  return pages;
}

const qtPages = await resolveQtPages();
const qtTables = [];
const qtLines = [];
const qtPageNotes = [];
for (const page of qtPages) {
  childPageTitles.length = 0;
  const tables = await collectTables(page.id, { maxDepth: 1 });
  const lines = await collectTextLines(page.id, { maxDepth: 1 });
  qtTables.push(...tables);
  qtLines.push(...lines);
  const note = `${page.title}: 표 ${tables.length}개, 줄 ${lines.length}개`;
  qtPageNotes.push(note);
  console.log(`  · ${note}`);
  tables.forEach((rows, index) => console.log(`      [표 ${index + 1}] 행 ${rows.length} · 첫 줄 ${JSON.stringify((rows[0] || []).slice(0, 8))}`));
  lines.slice(0, 5).forEach(text => console.log(`      | ${text.slice(0, 120).replace(/\n/g, ' ⏎ ')}`));
  if (qtTables.length) {
    console.log(`      (큐티 표 ${qtTables.length}개, 달력 형태 여부: ${qtTables.filter(isQtCalendarTable).length}개)`);
  }}

if (qtPages.length) {
  sources.qt = {
    source: { label: '큐티 본문', page: qtPages[0].id },
    tables: qtTables,
    lines: qtLines,
    childPageTitles: qtPageNotes
  };
  report.push(`- 큐티 본문(${qtPages.length}개 페이지): 표 ${qtTables.length}개, 텍스트 줄 ${qtLines.length}개`);
} else {
  sources.qt = await readSource('qt');
  report.push(`- ${SOURCES.qt.label}: 표 ${sources.qt.tables.length}개, 텍스트 줄 ${sources.qt.lines.length}개`);
}

console.log('원본 읽기 결과');
for (const line of report) console.log(line);
console.log(`  블록 종류: ${Object.entries(blockTypeCounts).map(([type, count]) => `${type} ${count}`).join(', ') || '(없음)'}`);

// 표를 못 찾거나 열을 못 맞출 때 원인을 볼 수 있도록, 모은 표의 머리글을 모두 남깁니다.
for (const key of Object.keys(SOURCES)) {
  const { source, tables, childPageTitles: titles } = sources[key];
  if (titles.length) console.log(`  ${source.label} 하위 페이지: ${titles.slice(0, 12).join(' / ')}`);
  tables.forEach((rows, index) => {
    console.log(`  ${source.label} [표 ${index + 1}] 행 ${rows.length} · 첫 줄 ${JSON.stringify((rows[0] || []).slice(0, 10))}`);
  });
}

if (INSPECT) {
  for (const key of Object.keys(SOURCES)) {
    const { source, tables, lines } = sources[key];
    const title = await pageTitle(source.page);
    const spec = COLUMN_SPECS[key];
    console.log(`\n=== ${source.label} (${source.page})${title ? ` · 제목: ${title}` : ''}`);
    tables.forEach((rows, index) => {
      console.log(`  [표 ${index + 1}] 행 ${rows.length} · 열 ${(rows[0] || []).length}`);
      console.log(`    머리글: ${JSON.stringify((rows[0] || []).slice(0, 12))}`);
      if (rows[1]) console.log(`    첫 행  : ${JSON.stringify(rows[1].slice(0, 12))}`);
      const mapping = mapColumns(rows[0], spec);
      console.log(`    인식  : 날짜=${mapping.date} 담당=${JSON.stringify(mapping.staff)} 항목=${JSON.stringify(mapping.fields)} (일치 ${mapping.hits})`);
    });
    if (!tables.length) console.log('  (표가 없습니다)');
    const sample = lines.slice(0, 8);
    if (sample.length) {
      console.log('  텍스트 예시:');
      sample.forEach(text => console.log(`    ${text.slice(0, 100)}`));
    }
  }
  console.log('\n--inspect 모드: 파일을 만들지 않았습니다.');
  process.exit(0);
}

const sunday = itemsFromTables('sun', sources.sun.tables);
const wednesday = itemsFromTables('wed', sources.wed.tables);
const friday = itemsFromTables('fri', sources.fri.tables);
const qtFromTables = itemsFromTables('qt', sources.qt.tables);
const qtFromLines = itemsFromLines(sources.qt.lines);
const qtFromCalendar = itemsFromCalendarTables(sources.qt.tables, sources.qt.lines.map(qtMonthHeadline).filter(Boolean));
const qtMerged = new Map();
for (const item of [...qtFromTables, ...qtFromLines, ...qtFromCalendar]) {
  qtMerged.set(item.date, Object.assign(qtMerged.get(item.date) || {}, item));
}
const qt = [...qtMerged.values()].sort((a, b) => a.date.localeCompare(b.date));
const qtMonths = monthsFromLines(sources.qt.lines);

const upcoming = items => items.filter(item => item.date >= TODAY.toISOString().slice(0, 10)).length;

console.log('\n동기화 결과');
console.log(`  주일예배        ${sunday.length}건 (오늘 이후 ${upcoming(sunday)}건)`);
console.log(`  수요예배        ${wednesday.length}건 (오늘 이후 ${upcoming(wednesday)}건)`);
console.log(`  금요성령집회    ${friday.length}건 (오늘 이후 ${upcoming(friday)}건)`);
console.log(`  큐티 본문       ${qt.length}건 (오늘 이후 ${upcoming(qt)}건)`);

const coreEmpty = !sunday.length && !wednesday.length && !friday.length;
if (coreEmpty) {
  console.error('\n✗ 주일·수요·금요 일정을 하나도 읽지 못했습니다. 페이지 구조가 바뀌었을 수 있습니다.');
  console.error('  NOTION_TOKEN=... node scripts/update-schedules.mjs --inspect 로 원본 표 구조를 확인해 주세요.');
  console.error('  기존 schedules-auto.js 는 덮어쓰지 않았습니다.');
  process.exit(1);
}

if (!qt.length) {
  console.warn('\n! 큐티 본문은 읽지 못했습니다. (기존 data.js 큐티 데이터는 그대로 남습니다)');
  console.warn('  --inspect 로 「매일의 향기」 페이지 구조를 확인해 주세요.');
}

// 큐티 페이지는 표 없이 글줄로만 되어 있는 경우가 많아, 읽은 줄을 로그에 남겨 둡니다.
// (결과가 비거나 적을 때 원본 표기를 바로 확인할 수 있게 합니다.)
if (qt.length < 5) {
  console.log('\n큐티 원본 글줄(진단용):');
  sources.qt.lines.slice(0, 20).forEach(text => console.log(`  | ${text.slice(0, 140).replace(/\n/g, ' ⏎ ')}`));

  // 읽힌 줄이 큐티 본문이 아닌 경우(안내문뿐인 경우)를 위해, 공유된 다른 후보 페이지를 찾아 남깁니다.
  const seen = new Set();
  for (const keyword of ['큐티', '생명의삶', '생명의 삶', '매일의 향기', '2026년']) {
    for (const found of await searchShared(keyword)) {
      if (seen.has(found.id) || found.id === SOURCES.qt.page) continue;
      seen.add(found.id);
      const parent = await describeParent(found.id);
      const siblings = parent.siblings && parent.siblings.length ? ` · 같은 부모의 페이지: ${parent.siblings.slice(0, 20).join(' / ')}` : '';
      console.log(`  ? 후보: ${found.title || '(제목 없음)'} · ${found.id} · 부모 ${parent.type || '?'} ${parent.parentTitle ? `「${parent.parentTitle}」` : ''}${siblings}`);
    }
  }
}

await writeFile(OUT_FILE, buildFile({ sunday, wednesday, friday, qt, qtMonths }), 'utf8');
console.log(`\n✅ ${OUT_FILE} 갱신 완료`);
