// kb upgrade：把 kb.json 升到目前的結構版本，並可填上或修改部門。
//
// 版本 1 → 2 只差 kb.json 多了選填的 department，頁面與來源的格式都沒變，所以升級只改 kb.json、
// 重新產生索引、附加一筆 log，做成一筆 commit。已經是目前版本時，只用來修改部門。

import fs from 'node:fs';
import path from 'node:path';
import { SCHEMA_VERSION } from './constants.js';
import { changes, git, hasIdentity, isRepoRoot } from './git.js';
import { writeIndexes } from './indexgen.js';
import { STATE_PATH, appendLog } from './init.js';
import { loadKb } from './kb.js';
import { validateKbJson } from './kbjson.js';

/**
 * @param {string} root 知識庫資料夾
 * @param {{ department?: string }} options department 有給就寫入（去掉頭尾空白）；沒給就保留原值
 * @returns {{ code: number, text: string }}
 */
export function upgradeKb(root, options = {}) {
  const fail = (message, next) => ({ code: 1, text: `[錯誤] ${message}\n  下一步：${next}` });
  if (!isRepoRoot(root)) return fail(`${root} 不是 git repo，無法記錄這次變更`, '請維護者在該資料夾執行 git init 並做第一筆 commit');
  if (fs.existsSync(path.join(root, ...STATE_PATH.split('/')))) {
    return fail('有一份來源正在處理中', '先完成（kb ingest commit）或放棄（kb ingest abort），再執行 kb upgrade');
  }
  const dirty = changes(root);
  if (dirty.length) {
    return fail(`工作區有還沒 commit 的變更：${dirty.slice(0, 5).map((c) => c.path).join('、')}${dirty.length > 5 ? ' …' : ''}`, '先用 kb commit "<說明>" 提交，或還原這些變更，再執行 kb upgrade');
  }
  if (!hasIdentity(root)) {
    return fail('git 還沒設定使用者名稱與信箱，無法建立 commit', '請使用者先執行：git config --global user.name "姓名" 與 git config --global user.email "信箱"');
  }

  const file = path.join(root, 'kb.json');
  const before = validateKbJson(fs.readFileSync(file, 'utf8'));
  if (before.issues.length) {
    return fail(`kb.json 目前就不合格：${before.issues.map((i) => i.message).join('；')}`, '先修正 kb.json 並執行 kb check，再執行 kb upgrade');
  }
  const old = before.meta;
  const hasDepartment = typeof options.department === 'string';
  const department = hasDepartment ? options.department.trim() : old.department;
  if (hasDepartment && !department) return fail('--department 後面沒有內容', 'kb upgrade --department "韌體開發部"；不屬於任何部門就不要加 --department');
  if (old.schema_version === SCHEMA_VERSION && department === old.department) {
    return { code: 0, text: `kb.json 已經是結構版本 ${SCHEMA_VERSION}${old.department ? `，部門是「${old.department}」` : '，沒有填部門'}，不需要變更。` };
  }

  // 欄位順序固定，與 kb init 寫出來的一致
  const meta = {
    name: old.name,
    title: old.title,
    description: old.description,
    owner: old.owner,
    ...(department ? { department } : {}),
    category: old.category,
    schema_version: SCHEMA_VERSION,
    confidentiality: old.confidentiality,
  };
  const text = `${JSON.stringify(meta, null, 2)}\n`;
  const after = validateKbJson(text);
  if (after.issues.length) {
    return fail(after.issues.map((i) => `${i.message}（正確寫法：${i.example}）`).join('；'), '修正後再執行一次 kb upgrade');
  }

  const notes = [];
  if (old.schema_version !== SCHEMA_VERSION) notes.push(`結構版本 ${old.schema_version} → ${SCHEMA_VERSION}`);
  if (department !== old.department) notes.push(`部門 ${old.department ? `「${old.department}」` : '（未填）'} → 「${department}」`);
  fs.writeFileSync(file, text);
  writeIndexes(loadKb(root));
  appendLog(root, `upgrade | ${meta.name}`, notes.map((n) => `- ${n}`));
  for (const args of [['add', '-A'], ['commit', '-q', '-m', `upgrade: ${notes.join('，')}`]]) {
    const r = git(root, args);
    if (!r.ok) return fail(`git ${args[0]} 失敗：${r.stderr}`, 'kb.json 已經改好但還沒 commit。排除 git 問題後，在知識庫資料夾執行 git add -A 與 git commit');
  }
  return { code: 0, text: [`已更新 kb.json：${notes.join('，')}。`, '', '下一步：這個知識庫有共享的話，執行 kb push 讓其他人取得。'].join('\n') };
}
