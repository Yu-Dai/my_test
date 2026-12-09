import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DEPARTMENT_MAX_CHARS, SCHEMA_VERSION, checkKb, git, initKb, upgradeKb, validateKbJson } from '../src/core/index.js';
import { Mounts } from '../src/mcp/mounts.js';
import { getWikiInfo } from '../src/mcp/tools.js';
import { CLI, KB_JSON } from './helpers.js';

Object.assign(process.env, { GIT_AUTHOR_NAME: 'tester', GIT_AUTHOR_EMAIL: 'tester@example.com', GIT_COMMITTER_NAME: 'tester', GIT_COMMITTER_EMAIL: 'tester@example.com' });

const FIELDS = { name: 'test-kb', title: '測試知識庫', description: '測試用', owner: 'tester', category: 'test', confidentiality: 'public' };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'llm-wiki-upgrade-'));
const readJson = (root) => JSON.parse(fs.readFileSync(path.join(root, 'kb.json'), 'utf8'));
const commits = (root) => git(root, ['log', '--format=%s']).stdout.trim().split('\n');
const codes = (meta) => validateKbJson(JSON.stringify(meta)).issues.map((i) => i.code);

/** 建一個結構版本 1 的知識庫：用 kb init 建好後，把 kb.json 換成舊版內容並 commit。 */
function oldKb() {
  const root = path.join(tmp(), 'kb');
  assert.equal(initKb(root, FIELDS).code, 0);
  fs.writeFileSync(path.join(root, 'kb.json'), `${JSON.stringify(KB_JSON, null, 2)}\n`);
  assert.ok(git(root, ['commit', '-q', '-am', '改回版本 1']).ok);
  return root;
}

test('kb.json：department 選填，只有結構版本 2 以上可以寫', () => {
  assert.deepEqual(codes(KB_JSON), [], '版本 1 沒有 department 仍然合格');
  assert.deepEqual(codes({ ...KB_JSON, schema_version: 2 }), [], '版本 2 可以不寫 department');
  assert.deepEqual(codes({ ...KB_JSON, schema_version: 2, department: '韌體開發部' }), []);
  assert.deepEqual(codes({ ...KB_JSON, department: '韌體開發部' }), ['kbjson-department-version']);
  for (const bad of ['', '   ', '第一行\n第二行', 'x'.repeat(DEPARTMENT_MAX_CHARS + 1), 12]) {
    assert.deepEqual(codes({ ...KB_JSON, schema_version: 2, department: bad }), ['kbjson-department'], JSON.stringify(bad));
  }
  const versionIssue = validateKbJson(JSON.stringify({ ...KB_JSON, department: '韌體開發部' })).issues[0];
  assert.match(versionIssue.example, /kb upgrade --department "韌體開發部"/);
});

test('init：有給 --department 就寫進 kb.json，沒給就沒有這個欄位', () => {
  const withDept = path.join(tmp(), 'kb');
  assert.equal(initKb(withDept, { ...FIELDS, department: ' 韌體開發部 ' }).code, 0);
  assert.deepEqual(Object.keys(readJson(withDept)), ['name', 'title', 'description', 'owner', 'department', 'category', 'schema_version', 'confidentiality']);
  assert.equal(readJson(withDept).department, '韌體開發部');
  assert.deepEqual(checkKb(withDept).issues, []);

  const without = path.join(tmp(), 'kb');
  assert.equal(initKb(without, FIELDS).code, 0);
  assert.equal('department' in readJson(without), false);
  assert.equal(readJson(without).schema_version, SCHEMA_VERSION);
});

test('upgrade：版本 1 升到目前版本並填上部門，做成一筆 commit，整庫仍然合格', () => {
  const root = oldKb();
  const r = upgradeKb(root, { department: '韌體開發部' });
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /結構版本 1 → 2，部門 （未填） → 「韌體開發部」/);
  assert.deepEqual(readJson(root), { name: 'test-kb', title: '測試知識庫', description: '測試用', owner: 'tester', department: '韌體開發部', category: 'test', schema_version: 2, confidentiality: 'public' });
  assert.equal(commits(root)[0], 'upgrade: 結構版本 1 → 2，部門 （未填） → 「韌體開發部」');
  assert.match(fs.readFileSync(path.join(root, 'log.md'), 'utf8'), /upgrade \| test-kb\n\n- 結構版本 1 → 2\n- 部門 （未填） → 「韌體開發部」/);
  assert.equal(git(root, ['status', '--porcelain']).stdout, '');
  assert.deepEqual(checkKb(root).issues, []);

  const again = upgradeKb(root, {});
  assert.equal(again.code, 0);
  assert.match(again.text, /不需要變更/);
  assert.equal(commits(root).length, 3, '沒有變更時不會多一筆 commit');
});

test('upgrade：不給部門時只升版本；已是目前版本時可以修改部門', () => {
  const root = oldKb();
  assert.equal(upgradeKb(root).code, 0);
  assert.equal(readJson(root).schema_version, 2);
  assert.equal('department' in readJson(root), false);

  assert.equal(upgradeKb(root, { department: '測試驗證部' }).code, 0);
  assert.equal(readJson(root).department, '測試驗證部');
  const changed = upgradeKb(root, { department: '硬體設計部' });
  assert.match(changed.text, /部門 「測試驗證部」 → 「硬體設計部」/);
  assert.equal(readJson(root).department, '硬體設計部');
});

test('upgrade：部門不合格、工作區有變更、來源處理中都擋下，kb.json 不變', () => {
  const root = oldKb();
  const before = fs.readFileSync(path.join(root, 'kb.json'), 'utf8');
  const same = () => assert.equal(fs.readFileSync(path.join(root, 'kb.json'), 'utf8'), before);

  assert.match(upgradeKb(root, { department: '   ' }).text, /--department 後面沒有內容/);
  assert.match(upgradeKb(root, { department: 'x'.repeat(DEPARTMENT_MAX_CHARS + 1) }).text, /最多 40 字/);
  same();

  fs.writeFileSync(path.join(root, 'raw', 'note.txt'), 'x\n');
  const dirty = upgradeKb(root, { department: '韌體開發部' });
  assert.equal(dirty.code, 1);
  assert.match(dirty.text, /還沒 commit 的變更：raw\/note\.txt/);
  same();
  fs.rmSync(path.join(root, 'raw', 'note.txt'));

  fs.writeFileSync(path.join(root, '.kb', 'ingest-state.json'), '{}');
  assert.match(upgradeKb(root, { department: '韌體開發部' }).text, /有一份來源正在處理中/);
  same();
});

test('CLI：kb upgrade 與 kb info 顯示部門；GetWikiInfo 列出部門', () => {
  const root = oldKb();
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args, '--kb', root], { encoding: 'utf8' });
  assert.match(run('info').stdout, /部門：（未填）/);
  const up = run('upgrade', '--department', '韌體開發部');
  assert.equal(up.status, 0, up.stderr);
  assert.match(run('info').stdout, /部門：韌體開發部\n分類：test\n結構版本：2/);
  assert.match(getWikiInfo(new Mounts([root])), /代號 test-kb｜測試知識庫｜部門 韌體開發部｜分類 test｜0 頁/);
});
