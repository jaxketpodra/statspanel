// ============================================================
// 🧠 记忆引擎 memory-engine.js — 世界书驱动角色记忆
// 设计：E:\Angel\projects\st-statspanel\记忆系统方案-v2.md
// 核心思想：世界书 = 记忆库。ST 原生负责检索(key)/注入(constant)/持久化/UI。
// 扩展只做三件事：交互建立、协议解析写入、动态 constant 翻转。
// ============================================================

import {
    eventSource,
    event_types,
    chat,
    name1,
    getRequestHeaders,
    saveSettingsDebounced,
    generateQuietPrompt,
} from '../../../../script.js';
import { getContext } from '../../../../scripts/st-context.js';
import { writeExtensionField } from '../../../../scripts/extensions.js';
import {
    loadWorldInfo,
    saveWorldInfo,
    updateWorldInfoList,
    createWorldInfoEntry,
    createNewWorldInfo,
    world_names,
    selected_world_info,
    getWorldInfoSettings,
    updateWorldInfoSettings,
    charUpdateAddAuxWorld,
    world_info,
} from '../../../../scripts/world-info.js';
// v4.10.5：Popup 已弃用（模态出戏）——改用悬浮气泡 + toastr

// ============================================================
// 常量
// ============================================================
const MEM_PREFIX = '安琪的角色卡管理-';   // 命名防冲突前缀（哥哥钦定）
const MEM_SUFFIX = '-记忆';
const GROUP_TAG = 'statspanel:';         // 条目分组前缀
const COMMENT_TAG = '由安琪的角色卡管理自动维护';
const CORE_LIMIT = 600;                  // 核心条目字符上限
const RECENT_LIMIT = 5;                  // 近期动态桶事件条数
const BOND_LIMIT = 8;                    // 重要羁绊条数
const ACTIVE_WINDOW = 6;                 // 活跃角色检测窗口（最近消息数）
const SUMMARY_EVERY = 30;                // 对话摘要触发轮数（哥哥拍板）
const KEEP_RECENT = 10;                  // 摘要保留最近轮数（哥哥拍板）
const MAX_EVENTS_PER_TURN = 3;           // 每轮 events.add 上限

// 条目类型（group 后缀）
const KIND = { CORE: 'core', RECENT: 'recent', BONDS: 'bonds', REVIEW: 'review' };

const MEM_SETTINGS_KEY = 'statspanel_memory_settings';
const MEM_CARD_KEY = 'statspanel_memory_cards';   // 每卡独立开关 {avatar: enabled|disabled}

// ============================================================
// 状态
// ============================================================
let memBook = null;          // 当前记忆世界书名
let memData = null;          // 世界书数据 {entries:{}}
let memEnabled = false;      // 当前卡记忆开关
let msgCounter = 0;          // 摘要计数
let lastSummaryAt = 0;       // 上次摘要时的 chat 长度
let memSettings = loadMemSettings();
let lastMemError = null;   // v3：上轮记忆写入失败原因（'json' | 'cap' | null，注入提示用）
// v3 总结触发状态（哥哥拍板：小总结每 N 轮触发；小总结 20 次后大总结压缩）
let summaryTrigger = 'none';   // 'none' | 'mini' | 'now'（buildProtocol 读取注入 [SUMMARY]/[SUMMARY NOW]）
let summaryCounter = 0;        // 距上次小总结的轮数
let miniSummaryCount = 0;      // 小总结累计次数（BIG_SUMMARY_EVERY 次后触发大总结）
const BIG_SUMMARY_EVERY = 20;  // 小总结 20 次 → 大总结（哥哥拍板）
// 回退快照支持（2026-08-14）：隐藏楼层范围记录（供消息级快照恢复 unhide）
let hiddenRanges = [];          // [{start, end}] 本消息触发的总结隐藏楼层
let lastHiddenByMes = null;     // 最近一次隐藏楼层关联的消息 index（index.js 快照用）
let curProcessingMesId = null;  // 当前正在处理的消息 index（hideOldMessages 关联用）

function loadMemSettings() {
    try { return JSON.parse(localStorage.getItem(MEM_SETTINGS_KEY)) || {}; } catch (e) { return {}; }
}
function saveMemSettings() {
    try { localStorage.setItem(MEM_SETTINGS_KEY, JSON.stringify(memSettings)); } catch (e) { }
}
function loadCardPref(avatar) {
    try { return JSON.parse(localStorage.getItem(MEM_CARD_KEY) || '{}')[avatar]; } catch (e) { return undefined; }
}
function saveCardPref(avatar, val) {
    try {
        const all = JSON.parse(localStorage.getItem(MEM_CARD_KEY) || '{}');
        all[avatar] = val;
        localStorage.setItem(MEM_CARD_KEY, JSON.stringify(all));
    } catch (e) { }
}

// ============================================================
// 工具
// ============================================================
function escHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function bookNameFor(charName) { return MEM_PREFIX + charName + MEM_SUFFIX; }

/** v4.10.2 世界书真实存在性检查（/file 级）
 * ⚠️ loadWorldInfo 对不存在的书也返回 {entries:{}}——服务端 /api/worldinfo/get 用 allowDummy=true 兜底，
 *    所以 loadWorldInfo 永远不能当"存在性"判据！必须查文件列表（/list 直取磁盘，world_names 可能 stale）
 */
async function worldFileExists(name) {
    try {
        const res = await fetch('/api/worldinfo/list', { method: 'POST', headers: getRequestHeaders(), body: JSON.stringify({}) });
        if (res.ok) {
            const list = await res.json();
            if (Array.isArray(list)) return list.some(f => (f.file_id || f.name) === name);
        }
    } catch (e) { }
    // 兜底：world_names 列表（可能 stale，但比没有强）
    return (Array.isArray(world_names) ? world_names : []).includes(name);
}
// 当前聊天的短标识（记忆条目按聊天分组隔离：同书不同 chatTag，切换时激活/禁用）
// chatIdOverride：CHAT_DELETED 时传被删聊天的文件名
function chatTag(chatIdOverride) {
    try {
        let id = chatIdOverride;
        if (!id) {
            const ctx = getContext();
            id = typeof ctx.getCurrentChatId === 'function' ? ctx.getCurrentChatId() : '';
        }
        const t = String(id || '').replace(/[^\w\u4e00-\u9fa5]/g, '').slice(-12);
        return t || 'chat';
    } catch (e) { return 'chat'; }
}
function groupFor(charName, kind) { return GROUP_TAG + charName + ':' + chatTag() + ':' + kind; }
// 从 group 解析 chatTag（兼容旧格式 statspanel:角色:kind → 返回 null）
function chatTagOfGroup(group) {
    const parts = String(group || '').split(':');
    // statspanel:角色:chatTag:kind (4段) 或 statspanel:角色:kind (3段=旧格式)
    return parts.length >= 4 ? parts[2] : null;
}
function currentCharName() {
    try { return getContext().name2 || ''; } catch (e) { return ''; }
}
function currentAvatar() {
    try {
        const c = getContext();
        return c.characters?.[c.characterId]?.avatar || '';
    } catch (e) { return ''; }
}

// ============================================================
// 角色卡 ↔ 世界书绑定（仅无作者书时用）
// ⚠️ 绝不写角色卡 data.extensions.world（那是作者绑定，只能绑一本！）
// 只用官方 aux 链接 charUpdateAddAuxWorld（"链接到世界书"，不覆盖主绑定）
// ============================================================
async function linkBookToCharacter(bookName) {
    try {
        const avatar = currentAvatar();
        if (!avatar || !bookName) return false;
        // v4.10 幂等：已在附加世界书链接里就不重复加（每次进卡都会调，防 charLore 重复条目）
        const fileName = String(avatar).replace(/\.[^/.]+$/, '');
        const cl = world_info?.charLore || [];
        const entry = cl.find(e => e.name === fileName);
        if (entry && Array.isArray(entry.extraBooks) && entry.extraBooks.includes(bookName)) return true;
        charUpdateAddAuxWorld(avatar, bookName);
        return true;
    } catch (e) {
        console.error('[Memory] 链接世界书失败:', e);
        return false;
    }
}

// 清理旧的全局挂载（v3.0.1 之前用 selected_world_info 挂全局，改为角色卡链接后清掉避免跨卡激活）
function unlinkGlobalBook(bookName) {
    try {
        if (world_info && Array.isArray(world_info.globalSelect) && world_info.globalSelect.includes(bookName)) {
            world_info.globalSelect = world_info.globalSelect.filter(n => n !== bookName);
        }
        if (Array.isArray(selected_world_info) && selected_world_info.includes(bookName)) {
            const rest = selected_world_info.filter(n => n !== bookName);
            updateWorldInfoSettings(getWorldInfoSettings(), rest);
        }
    } catch (e) { }
}
function today() { return new Date().toISOString().slice(0, 10); }
function tsLabel(ts) {
    try { return new Date(ts).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }); } catch (e) { return ''; }
}

// ============================================================
// 1. 初始化：检测绑定世界书 → 交互建立
// ============================================================
export async function initMemory() {
    try {
        console.log('[Memory] 🧠 v4.0.3 记忆引擎启动（卡片记忆模块版）');
        await detectAndSetup();
        bindEvents();
        console.log('[Memory] 🧠 记忆引擎就绪 | 书:' + (memBook || '未启用') + ' | enabled:' + memEnabled);
    } catch (e) {
        console.error('[Memory] 初始化失败:', e);
    }
}

async function detectAndSetup() {
    // 角色/聊天数据未就绪（页面加载早期）→ 延迟重试，绝不提前建书/弹窗
    let ch = null;
    let chatIdReady = false;
    try {
        const ctx = getContext();
        ch = ctx.characters?.[ctx.characterId];
        chatIdReady = typeof ctx.getCurrentChatId === 'function' && !!ctx.getCurrentChatId();
    } catch (e) { }
    if (!ch || !ch.name || !ch.data || !chatIdReady) {
        // v4.10.1 诊断：静默重试是"新卡不触发"的头号嫌疑——加日志+上限，F12 一眼定位卡在哪
        const retry = (detectAndSetup._retry || 0) + 1;
        detectAndSetup._retry = retry;
        if (retry <= 15) {
            if (retry === 1 || retry % 5 === 0) {
                console.log(`[Memory] ⏳ 数据未就绪重试#${retry}/15 | 角色:${ch?.name || '无'} | data:${!!ch?.data} | chatId就绪:${chatIdReady}`);
            }
            setTimeout(() => { detectAndSetup(); }, 1200);
        } else {
            console.warn('[Memory] ⚠️ 就绪检查超时（15次×1.2s），本次放弃 | 角色:', ch?.name, '| data:', !!ch?.data, '| chatId就绪:', chatIdReady);
        }
        return;
    }
    detectAndSetup._retry = 0;
    console.log('[Memory] 🔍 detectAndSetup | 角色:', ch.name);
    const charName = ch.name;   // 用角色卡 name（比 name2 更早可用）
    const avatar = ch.avatar || currentAvatar();
    // 排除系统聊天/欢迎页
    if (charName === 'SillyTavern System' || charName === 'Assistant') {
        memEnabled = false;
        return;
    }
    // 每卡独立开关
    if (loadCardPref(avatar) === 'disabled') {
        memEnabled = false;
        return;
    }

    // 📌 记忆写「作者绑定的书」（哥哥拍板：角色卡只能绑定一本世界书，不能搞新书顶掉作者的）
    // 作者书（data.extensions.world）优先，跨聊天共享 = 角色记忆；无作者书才用专属书（自动建+链接）
    // statspanel 状态树（道具/好感/数值）本来就是 per-chat 隔离的（localStorage 按 chatId），新聊天自动重置
    const charWorld = ch.data?.extensions?.world;
    let data = null;
    // ⚠️ v4.10 防呆：作者槽被记忆书占用（历史污染）→ 不视为作者书，转专属书分支
    // ⚠️ v4.10.2：loadWorldInfo 对不存在的书也返回 {entries:{}}（服务端 allowDummy 兜底）——存在性必须用 worldFileExists 查真实文件列表
    if (charWorld && !String(charWorld).startsWith(MEM_PREFIX) && await worldFileExists(charWorld)) {
        try { data = await loadWorldInfo(charWorld); } catch (e) { }
        if (data) {
            memBook = charWorld;
            memData = data;
            memEnabled = true;
            console.log('[Memory] 📖 写入作者书:', charWorld);
            await activateCurrentChatMemory();   // 只激活当前聊天的记忆条目
            return;
        }
    } else if (charWorld) {
        console.warn('[Memory] ⚠️ 作者槽不可用（污染或文件缺失）:', charWorld, '→ 转专属书分支');
    }
    // 无作者书 → 专属记忆书（角色级共享，存在则复用）
    const book = bookNameFor(charName);
    const bookExists = await worldFileExists(book);   // v4.10.2：真实文件级检查
    if (bookExists) {
        try { data = await loadWorldInfo(book); } catch (e) { }
    }
    if (!bookExists) {
        // v5.2：作者内嵌世界书（character_book）存在 → 不弹我们的窗（避免和 ST 的
        // 「Import Card Lore」弹窗打架，哥哥实测双弹窗）。等用户确认 ST 导入 →
        // extensions.world 绑定作者书 → 下次检测走上面作者书分支自动接管。
        // 用户拒绝导入 → 也不建专属书（作者书随时可导入，避免两套书并存混乱）
        const chData = ch.data || {};
        if (chData.character_book) {
            memEnabled = false;
            console.log('[Memory] 📖 检测到作者内嵌世界书「' + (chData.character_book.name || '未命名') + '」→ 跳过记忆库弹窗（让位给 ST 导入弹窗）。导入后自动用作者书；如不导入，可在角色面板「More…→Import Card Lore」随时导入');
            return;
        }
        // v4.10：书不存在 → 先弹窗问用户
        console.log('[Memory] 🆕 专属记忆书不存在，弹窗询问:', book);
        const choice = await askSetupChoice(charName);
        console.log('[Memory] 弹窗结果:', choice);
        if (choice !== 'create') {
            memEnabled = false;
            console.log('[Memory] ⏸ 用户选择暂不建立记忆库（下次进卡还会询问）:', charName);
            return;
        }
        // ⚠️ 不用 createNewWorldInfo / updateWorldInfoList：内部 trigger UI → ST AutoComplete 崩溃
        // saveWorldInfo 直写文件（纯数据操作不碰 UI）
        try {
            await saveWorldInfo(book, { entries: {} }, true);
            console.log('[Memory] 🆕 建专属记忆书:', book);
            // v4.10.3 列表即时可见（哥哥：「世界书看不到必须刷新浏览器」）：
            // 不调 updateWorldInfoList（trigger change → AutoComplete 崩），改数据+DOM 双插，零事件
            if (!world_names.includes(book)) {
                world_names.push(book);
                const idx = String(world_names.length - 1);
                for (const sel of ['#world_info', '#world_editor_select']) {
                    const el = document.querySelector(sel);
                    if (el && ![...el.options].some(o => o.text === book)) el.append(new Option(book, idx));
                }
                console.log('[Memory] 📋 世界书列表已即时插入（无需刷新）:', book);
            }
            data = await loadWorldInfo(book);
        } catch (e) {
            console.error('[Memory] 建书失败:', e);
        }
        if (!data) {
            memEnabled = false;
            console.warn('[Memory] 记忆书不可用:', book);
            return;
        }
    }
    if (data) {
        memBook = book;
        memData = data;
        memEnabled = true;
        await linkBookToCharacter(book);   // 链接到角色卡（aux，不覆盖作者绑定——这里本来就没作者书）
        await activateCurrentChatMemory();
        console.log('[Memory] 专属记忆书就绪:', book);
    } else {
        memEnabled = false;
        console.warn('[Memory] 记忆书不可用');
    }
}

// 交互气泡：右下角悬浮非模态（哥哥：模态弹窗出戏，v4.10.5 改悬浮气泡）
async function askSetupChoice(charName) {
    return new Promise((resolve) => {
        try {
            document.getElementById('ws-mem-bubble')?.remove();
            if (!document.getElementById('ws-mem-bubble-css')) {
                const st = document.createElement('style');
                st.id = 'ws-mem-bubble-css';
                st.textContent = '@keyframes wsBubbleIn{from{transform:translateY(16px);opacity:0}to{transform:none;opacity:1}}#ws-mem-bubble button:hover{filter:brightness(1.15)}';
                document.head.appendChild(st);
            }
            const el = document.createElement('div');
            el.id = 'ws-mem-bubble';
            el.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:9999;max-width:320px;background:var(--SmartThemeBlurTintColor,rgba(20,18,35,0.96));border:1px solid var(--SmartThemeBorderColor,#444);border-radius:12px;padding:14px 16px;box-shadow:0 6px 24px rgba(0,0,0,0.5);color:var(--SmartThemeBodyColor,#ddd);font-size:13px;line-height:1.6;animation:wsBubbleIn .25s ease-out';
            el.innerHTML = `
                <div style="font-size:14px;font-weight:700;margin-bottom:6px">🧠 检测到新角色「${escHtml(charName)}」</div>
                <div style="opacity:0.85;margin-bottom:10px">要为这位角色建立<b>记忆库</b>吗？<br><span style="opacity:0.7;font-size:12px">记忆存进世界书，跨聊天保留；随时可在「世界信息」查看/编辑。</span></div>
                <div style="display:flex;gap:8px">
                    <button data-act="create" style="flex:1;padding:6px 0;border:none;border-radius:8px;background:#7c5cff;color:#fff;cursor:pointer;font-weight:700">📖 建立记忆库</button>
                    <button data-act="skip" style="padding:6px 12px;border:1px solid #555;border-radius:8px;background:transparent;color:inherit;cursor:pointer">⏸ 暂不</button>
                </div>`;
            el.querySelector('[data-act="create"]').onclick = () => { el.remove(); resolve('create'); };
            el.querySelector('[data-act="skip"]').onclick = () => { el.remove(); resolve('skip'); };
            document.body.appendChild(el);
        } catch (e) {
            console.error('[Memory] 悬浮气泡失败，默认不启用:', e);
            resolve('skip');
        }
    });
}

function bindEvents() {
    // 注意：MESSAGE_RECEIVED 不在引擎里绑，由 index.js 的 onMessageReceived 统一调 processMemoryMessage()
    // （防止同一消息被两个监听器各处理一次 → 记忆重复写入）
    eventSource.on(event_types.CHAT_CHANGED, onMemChatChanged);
    // 删除聊天记录 = 世界重置 → 该聊天的记忆条目删除（哥哥拍板："还要记忆干啥"）
    eventSource.on(event_types.CHAT_DELETED, onChatDeleted);
}

// 删除聊天 → 删除该聊天的记忆条目 + 悬浮气泡提醒
async function onChatDeleted(chatFileName) {
    // v4.10.5 竞态修复（哥哥实测「记忆没删+弹窗没出」）：删当前聊天时 replaceCurrentChat 先触发
    // CHAT_CHANGED → memBook/memData 被清空重建中 → 旧代码早退 = 啥都没干。
    // 修复：运行时书不可用就自己按角色解析加载，不依赖 memBook 状态
    try {
        const tag = chatTag(chatFileName);   // 被删聊天的 tag（参数是文件名）
        let book = memBook, data = memData;
        if (!book || !data) {
            const ctx = getContext();
            const ch = ctx.characters?.[ctx.characterId];
            const cw = ch?.data?.extensions?.world;
            book = (cw && !String(cw).startsWith(MEM_PREFIX)) ? cw : bookNameFor(ch?.name || '');
            if (!book || !(await worldFileExists(book))) return;
            data = await freshLoadWorldInfo(book);   // v6.8：删条目基于磁盘最新（防缓存旧状态误删/覆盖）
            if (!data) return;
        }
        let removed = 0;
        for (const [uid, e] of Object.entries(data.entries)) {
            if (e.group && e.group.startsWith(GROUP_TAG) && chatTagOfGroup(e.group) === tag) {
                delete data.entries[uid];
                removed++;
            }
        }
        if (removed) {
            await saveWorldInfo(book, data, true);
            console.log(`[Memory] 🗑️ 聊天「${chatFileName}」已删除，清除记忆条目 ${removed} 条（世界重置）`);
            // v4.10.5：模态弹窗 → 悬浮气泡（哥哥：出戏）
            try { toastr.info(`已删除该聊天的 ${removed} 条记忆，世界已重置`, '🧠 记忆清理'); } catch (e) { }
        }
    } catch (e) {
        console.error('[Memory] 删除聊天记忆失败:', e);
    }
}

// ============================================================
// v6.8 写回防覆盖：ST 的 loadWorldInfo 读内存缓存（worldInfoCache）——
// 用户在世界书 UI 关闭条目（disable:true）后，缓存可能还是旧状态（或根本没同步），
// 我们直接用旧 data 写回 → 把用户关闭的条目重新打开（哥哥实测 bug）
// 修复：每次保存前 fetch 直读磁盘（绕过缓存），合并「磁盘最新状态 + 我们的记忆条目」
// ============================================================
async function freshLoadWorldInfo(name) {
    try {
        const r = await fetch('/api/worldinfo/get', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ name }),
            cache: 'no-cache',
        });
        if (!r.ok) return null;
        return await r.json();
    } catch (e) { return null; }
}

/** 保存前刷新：磁盘状态为准，只覆盖我们自己的记忆条目（GROUP_TAG 前缀），
 *  用户手动改的条目（含刚关闭的 disable）原样保留 */
async function refreshMemDataBeforeSave() {
    try {
        if (!memBook) return;
        const fresh = await freshLoadWorldInfo(memBook);
        if (!fresh || !fresh.entries) return;   // 磁盘读不到就保持现状
        const merged = { ...fresh, entries: { ...fresh.entries } };
        for (const [uid, e] of Object.entries(memData.entries || {})) {
            if (e.group && e.group.startsWith(GROUP_TAG)) merged.entries[uid] = e;   // 我们的条目用内存版
        }
        memData = merged;
    } catch (e) { /* 刷新失败保持 memData（不阻塞保存） */ }
}

// ============================================================
// 2. 协议解析：从回复文本提取 memory 操作
// ============================================================
export function extractMemoryOps(text) {
    if (!text || typeof text !== 'string') return null;
    const re = /```(?:json)?\s*(\{[\s\S]*?\})\s*```/g;
    let match, merged = null;
    while ((match = re.exec(text)) !== null) {
        try {
            const cleaned = match[1].replace(/,\s*([}\]])/g, '$1');
            const d = JSON.parse(cleaned);
            if (!d || typeof d !== 'object' || !d.memory || typeof d.memory !== 'object') continue;
            if (!merged) merged = { for: null, json: null, core: null, events: [], forget: [] };
            const m = d.memory;
            // for = 记忆归属角色（优先显式指定；缺省时由 applyMemoryOps 从状态块推断）
            if (!merged.for && typeof m.for === 'string' && m.for.trim()) merged.for = m.for.trim();
            // v3：json = 完整记忆库（LLM 输出全量，扩展校验落盘；多块最后者胜）
            if (m.json != null) merged.json = m.json;
            // 旧三桶格式（M2 兼容：LLM 混用时仍走旧逻辑）
            if (m.core && typeof m.core === 'object') {
                if (!merged.core) merged.core = {};
                Object.assign(merged.core, m.core);
            }
            if (Array.isArray(m.events)) merged.events.push(...m.events);
            if (Array.isArray(m.forget)) merged.forget.push(...m.forget);
        } catch (e) { /* 非 JSON 块忽略 */ }
    }
    return merged;
}

// ============================================================
// 3. 应用 memory 操作 → 世界书条目
// ============================================================
// 记忆归属解析：for 显式指定 > 状态块 npc 路径 > 消息发送者
function resolveMemoryOwner(ops, actorName) {
    if (ops?.for && String(ops.for).trim()) return String(ops.for).trim();
    // 从同一条消息的状态块推断：找第一个 npc_ 路径（npc_苏桃.xxx → 苏桃）
    try {
        const lastMes = Array.isArray(chat) ? chat[chat.length - 1] : null;
        if (lastMes && lastMes.mes) {
            const diff = extractDiffFromText(lastMes.mes);
            if (diff) {
                const npc = findFirstNpcInDiff(diff);
                if (npc) return npc;
            }
        }
    } catch (e) { }
    // 消息发送者名 fallback：过滤掉角色卡名（卡名不是角色！所有卡都是群像）
    if (actorName) {
        try {
            const ctx = getContext();
            const cardName = ctx.characters?.[ctx.characterId]?.name;
            if (actorName === cardName) actorName = '';
        } catch (e) { }
    }
    // ⚠️ 绝不 fallback 到角色卡名——没有明确角色就不写
    return actorName || '';
}

// 轻量状态块解析（只取 npc 路径，不依赖 statspanel 内部）
function extractDiffFromText(text) {
    try {
        const re = /```(?:json)?\s*(\{[\s\S]*?\})\s*```/g;
        let m, merged = {};
        while ((m = re.exec(text)) !== null) {
            const cleaned = m[1].replace(/,\s*([}\]])/g, '$1');
            const d = JSON.parse(cleaned);
            if (!d || typeof d !== 'object') continue;
            for (const op of ['set', 'inc', 'add']) {
                if (d[op] && typeof d[op] === 'object') {
                    if (!merged[op]) merged[op] = {};
                    Object.assign(merged[op], d[op]);
                }
            }
        }
        return merged;
    } catch (e) { return null; }
}
function findFirstNpcInDiff(diff) {
    for (const op of ['add', 'set', 'inc']) {
        const o = diff?.[op];
        if (!o || typeof o !== 'object') continue;
        for (const k of Object.keys(o)) {
            if (k.startsWith('npc_')) return k.slice(4);
        }
    }
    return null;
}

/** M3.5 机械修复 LLM 常见 JSON 错误（纯技术活不碰语义；修复后仍非法才拒绝）：
 *  ①尾逗号 ②单引号→双引号 ③缺引号的 key（中文/英文/数字） */
function repairJson(s) {
    if (!s) return s;
    let out = String(s);
    out = out.replace(/,\s*([}\]])/g, '$1');   // 尾逗号
    out = out.replace(/'/g, '"');              // 单引号 → 双引号
    // 缺开引号的 key（key 后跟闭合引号+冒号：`未完成":` → `"未完成":`）
    out = out.replace(/([{,]\s*)([A-Za-z_\u4e00-\u9fa5][\w\u4e00-\u9fa5]*)("\s*:)/g, '$1"$2$3');
    // 缺引号的 key（key 后直接冒号：`未完成:` → `"未完成":`）
    out = out.replace(/([{,]\s*)([A-Za-z_\u4e00-\u9fa5][\w\u4e00-\u9fa5]*)(\s*:)/g, '$1"$2"$3');
    return out;
}

export async function applyMemoryOps(ops, actorName) {
    if (!ops || !memBook || !memData || !memEnabled) return;
    const who = resolveMemoryOwner(ops, actorName);
    if (!who) return;

    // ⚠️ v4.4 用户名拦截（哥哥拍板：记忆 key/归属必须是角色名，绝不能用用户名）：
    // LLM 可能把 for 写成事件主角（阿咔咔丶/{{user}}）——记忆归属者必须是角色，玩家名直接丢弃
    try {
        const ctx = getContext();
        const playerName = ctx.name1 || '{{user}}';
        if (who === playerName || who === '{{user}}' || who === '玩家' || who === 'User' || who === 'user') {
            console.warn('[Memory] ⚠️ 丢弃玩家名记忆（归属必须是角色）:', who);
            return;
        }
    } catch (e) { }

    try {
        // ========== v3：json 完整记忆库（方案 v3，M2）==========
        if (ops.json != null) {
            // JSON 合法性校验（LLM 输出可能是对象或字符串）
            let jsonStr;
            try {
                jsonStr = typeof ops.json === 'string' ? ops.json : JSON.stringify(ops.json);
                jsonStr = repairJson(jsonStr);   // M3.5：机械修复常见错误（缺引号key/尾逗号/单引号）
                JSON.parse(jsonStr);   // 修复后仍非法即抛
            } catch (e) {
                lastMemError = 'json';
                jsonStr = null;   // M3.1 修复：坏 JSON 必须阻止写入（此前 bug：jsonStr 有值仍会落盘 → 条目损坏 → 后续全部无法更新）
                console.warn('[Memory] ⚠️ 记忆 JSON 非法，拒绝写入（保留旧版）:', e);
            }
            if (jsonStr) {
                // 容量校验（去 JSON 符号后实际文本字符数）
                const cap = memSettings.cap ?? 2200;
                const textLen = String(jsonStr).replace(/[\s{}[\],:"\\]/g, '').length;
                if (textLen > cap) {
                    lastMemError = 'cap';
                    console.warn(`[Memory] ⚠️ 记忆超限 ${textLen}/${cap}，拒绝写入（保留旧版）`);
                } else {
                    // 写入 v3 条目
                    let entry = v3EntryFor(who);
                    if (!entry) { ensureV3MemEntry(who); entry = v3EntryFor(who); }
                    if (entry) {
                        entry.content = `# 这是${who}关于{{user}}的记忆库\n\`\`\`json\n${jsonStr}\n\`\`\``;
                        entry.constant = true;   // 有内容即常驻
                        lastMemError = null;
                        await refreshMemDataBeforeSave();
                        await saveWorldInfo(memBook, memData, true);
                        console.log('[Memory] 🧠 v3 记忆已写入:', who, '(' + textLen + '字)');
                    }
                }
            }
        }
        // ========== 旧三桶格式（v3 起停用：协议已切 memory.json，收到旧格式忽略并提示）==========
        if (ops.core || ops.events || ops.forget) {
            console.warn('[Memory] ⚠️ 收到旧三桶格式 memory 操作（已停用，请使用 memory.json）:', who);
        }
        // 统一保存 + 动态 constant
        await updateActiveConstant(true);
        // 通知 statspanel 刷新记忆视图
        if (typeof window.__wsRenderMem === 'function') window.__wsRenderMem();
    } catch (e) {
        console.error('[Memory] 应用记忆操作失败:', e);
    }
}

// ---------- 核心记忆（L1）----------
function setCoreMemory(charName, coreObj) {
    const entry = getOrCreateEntry(charName, KIND.CORE);
    // 解析已有 content 为行
    const lines = String(entry.content || '').split('\n').filter(Boolean);
    const map = new Map();
    for (const ln of lines) {
        const i = ln.indexOf('：');
        if (i > 0) map.set(ln.slice(0, i), ln.slice(i + 1));
    }
    for (const [k, v] of Object.entries(coreObj)) {
        map.set(String(k), String(v ?? ''));
    }
    // 组装 + 截断
    let out = '';
    for (const [k, v] of map) {
        const ln = `${k}：${v}`;
        if (out.length + ln.length + 1 > CORE_LIMIT) break;
        out += (out ? '\n' : '') + ln;
    }
    entry.content = bucketHeader(charName, KIND.CORE) + (out ? '\n' + out : '');
    entry.key = [charName];                    // key 只放角色名（触发词）
    entry.constant = true;
    entry.comment = `【${charName}】核心记忆 | ${COMMENT_TAG} | 更新:${today()}`;
}

// ---------- 近期动态桶（L2 事件）----------
function addRecentEvents(charName, events) {
    const entry = getOrCreateEntry(charName, KIND.RECENT);
    const lines = parseEventLines(entry.content);
    for (const ev of events) {
        const summary = String(ev.summary ?? '').trim().slice(0, 200);
        if (!summary) continue;
        const imp = Math.max(1, Math.min(5, Number(ev.importance) || 1));
        // v4.2 分流（哥哥反馈 recent/bonds 重复）：importance≥4 只进羁绊桶，<4 只进近期桶，不双写
        if (imp >= 4) {
            addBond(charName, ev);
            continue;
        }
        lines.push({ ts: Date.now(), summary, imp, tags: Array.isArray(ev.tags) ? ev.tags.map(String) : [] });
    }
    // 去重：同 summary 只留最新一条
    const seen = new Set();
    const dedup = [];
    for (let i = lines.length - 1; i >= 0; i--) {
        const s = lines[i].summary;
        if (!seen.has(s)) { seen.add(s); dedup.unshift(lines[i]); }
    }
    while (dedup.length > RECENT_LIMIT) dedup.shift();   // 超限丢最旧
    entry.content = bucketHeader(charName, KIND.RECENT) + '\n' + dedup.map(l => `[${tsLabel(l.ts)}] ${l.summary}`).join('\n');
    entry.key = [charName];                    // key 只放角色名，tags 不进 key（防误触发）
    entry.constant = true;
    entry.comment = `【${charName}】近期动态 | ${COMMENT_TAG} | 更新:${today()}`;
}

// ---------- 重要羁绊桶 ----------
function addBond(charName, ev) {
    const entry = getOrCreateEntry(charName, KIND.BONDS);
    const lines = parseEventLines(entry.content);
    const summary = String(ev.summary ?? '').trim().slice(0, 200);
    if (!summary) return;
    const imp = Math.max(1, Math.min(5, Number(ev.importance) || 4));
    lines.push({ ts: Date.now(), summary, imp, tags: Array.isArray(ev.tags) ? ev.tags.map(String) : [] });
    // 去重
    const seen = new Set();
    const dedup = [];
    for (let i = lines.length - 1; i >= 0; i--) {
        const s = lines[i].summary;
        if (!seen.has(s)) { seen.add(s); dedup.unshift(lines[i]); }
    }
    while (dedup.length > BOND_LIMIT) dedup.shift();
    entry.content = bucketHeader(charName, KIND.BONDS) + '\n' + dedup.map(l => `[${tsLabel(l.ts)}] ${l.summary}`).join('\n');
    entry.key = [charName];                    // key 只放角色名（重要羁绊也靠角色名触发）
    entry.constant = true;
    entry.comment = `【${charName}】重要羁绊 | ${COMMENT_TAG} | 更新:${today()}`;
}

// ---------- forget ----------
function forgetMemory(charName, forgetList) {
    // forget 支持两种：条目类型名（'recent'/'bonds'）或事件文本片段
    for (const f of forgetList) {
        const kind = String(f);
        if (kind === KIND.RECENT || kind === KIND.BONDS || kind === KIND.CORE || kind === KIND.REVIEW) {
            const e = findEntry(charName, kind);
            if (e) { e.content = ''; e.constant = false; }
            continue;
        }
        // 按文本片段匹配删除事件行
        for (const kind2 of [KIND.RECENT, KIND.BONDS]) {
            const e = findEntry(charName, kind2);
            if (!e || !e.content) continue;
            const kept = e.content.split('\n').filter(ln => !ln.includes(f));
            e.content = kept.join('\n');
        }
    }
}

// ---------- 剧情回顾（对话摘要）----------
async function setReviewEntry(summary) {
    const entry = getOrCreateEntry('__summary__', KIND.REVIEW);   // 剧情回顾按聊天存，不按角色（卡名不是角色）
    entry.content = String(summary).slice(0, 2000);
    entry.disable = true;          // 归档：不激活不注入，仅存档
    entry.constant = false;
    entry.comment = `${COMMENT_TAG} | 剧情回顾(摘要) | ${today()}`;
    await refreshMemDataBeforeSave();   // v6.8：写回前磁盘状态刷新（防覆盖用户关闭的条目）
    await saveWorldInfo(memBook, memData, true);
}

// ============================================================
// 条目工具
// ============================================================
function findEntry(charName, kind) {
    if (!memData?.entries) return null;
    const group = groupFor(charName, kind);
    for (const e of Object.values(memData.entries)) {
        if (e.group === group) return e;
    }
    return null;
}
function getOrCreateEntry(charName, kind) {
    const found = findEntry(charName, kind);
    if (found) return found;
    const entry = createWorldInfoEntry(memBook, memData);
    entry.group = groupFor(charName, kind);
    entry.comment = `【${charName}】${kindLabel(kind)} | ${COMMENT_TAG}`;
    entry.content = '';
    entry.key = [charName];
    entry.constant = false;
    entry.order = 1000;            // 靠后注入：预算不够先保作者设定
    entry.position = 0;
    entry.depth = 4;
    entry.probability = 100;
    entry.useProbability = true;
    return entry;
}
function kindLabel(kind) {
    return { core: '核心记忆', recent: '近期动态', bonds: '重要羁绊', review: '剧情回顾' }[kind] || kind;
}
function parseEventLines(content) {
    // 解析 "[M/D] 摘要" 行为结构化（补全缺失字段）
    const out = [];
    for (const ln of String(content || '').split('\n')) {
        const s = ln.trim();
        if (!s) continue;
        const m = s.match(/^\[(\d{1,2}\/\d{1,2})\]\s*(.*)$/);
        out.push({ ts: Date.now(), summary: m ? m[2] : s, imp: 1, tags: [] });
    }
    return out;
}
function collectTags(lines) {
    const tags = [];
    for (const l of lines) {
        if (Array.isArray(l.tags)) for (const t of l.tags) {
            if (t && !tags.includes(t)) tags.push(t);
        }
    }
    return tags.slice(0, 6);   // key 数量控制
}

// ============================================================
// 4. 动态 constant：只常驻"活跃角色"的记忆（防膨胀核心）
// ============================================================
async function updateActiveConstant(doSave = false) {
    if (!memData?.entries) return;
    const active = computeActiveChars();
    let changed = false;
    for (const e of Object.values(memData.entries)) {
        if (!e.group || !e.group.startsWith(GROUP_TAG)) continue;
        const char = e.group.slice(GROUP_TAG.length).split(':')[0];
        const shouldConst = active.has(char) && !e.disable && e.content;
        if (!!e.constant !== shouldConst) {
            e.constant = shouldConst;
            changed = true;
        }
    }
    if (changed && doSave && memBook && memData) {
        await refreshMemDataBeforeSave();   // v6.8：写回前磁盘状态刷新（防覆盖用户关闭的条目）
        await saveWorldInfo(memBook, memData, true);   // immediately：防共享防抖丢失
    }
    return changed;
}

function computeActiveChars() {
    const active = new Set();
    // ⚠️ 不加角色卡名（卡名不是角色！所有卡都是群像）——只认真实 npc
    // 最近窗口消息文本
    const recent = Array.isArray(chat) ? chat.slice(-ACTIVE_WINDOW) : [];
    const text = recent.map(m => String(m?.mes || '')).join('\n');
    // 从 statspanel 状态树取 npc 名（index.js 提供）
    try {
        const npcNames = typeof window.__wsGetNpcNames === 'function' ? window.__wsGetNpcNames() : [];
        for (const n of npcNames) {
            if (n && n.length >= 2 && text.includes(n)) active.add(n);
        }
    } catch (e) { }
    return active;
}

// ============================================================
// 8. 角色卡片记忆模块（哥哥需求：记忆做成卡片里可折叠模块，分离式也支持）
// ============================================================
// 判断条目是否有实际内容（排除头部说明行）
function hasMemBody(e) {
    if (!e || !e.content) return false;
    const lines = String(e.content).split('\n');
    return lines.some(l => l.trim() && !l.trim().startsWith('这是'));
}

// 该角色记忆库有几层有内容的记忆（折叠态徽章用；v3：数五层里非空的层数）
export function getCharacterMemoryCount(charName) {
    try {
        if (!memBook || !memData || !charName) return 0;
        const entry = v3EntryFor(charName);
        if (!entry) return 0;
        const m = String(entry.content || '').match(/```json\s*([\s\S]*?)```/);
        if (!m) return 0;
        let mem;
        try { mem = JSON.parse(m[1]); } catch (e) { return 0; }
        if (typeof mem !== 'object' || Array.isArray(mem) || !mem) return 0;
        const layerNames = ['身份锚点', '事件叙事', '情感纹理', '知识图谱', '未完成'];
        return layerNames.filter(ln => mem[ln] != null && mem[ln] !== '' && !(Array.isArray(mem[ln]) && mem[ln].length === 0)).length;
    } catch (e) { return 0; }
}

/** M4.5：记忆层美化渲染——数组→列表（事件带时间/🔥重要性），对象→键值对，其余→文本 */
function renderLayerHtml(data) {
    if (data === null || data === undefined || data === '') return '';
    if (Array.isArray(data)) {
        if (!data.length) return '';
        let rows = '';
        for (const item of data) {
            if (typeof item === 'object' && item !== null) {
                const when = item.when ? `<span class="ws-mem-when">${escHtml(String(item.when))}</span>` : '';
                const what = escHtml(String(item.what || item.summary || item.content || JSON.stringify(item)));
                const imp = Number(item.importance) >= 4 ? '<span class="ws-mem-imp">🔥</span>' : '';
                rows += `<div class="ws-mem-row">${when}${imp}<span>${what}</span></div>`;
            } else {
                rows += `<div class="ws-mem-row"><span class="ws-mem-todo">☐</span><span>${escHtml(String(item))}</span></div>`;
            }
        }
        return rows;
    }
    if (typeof data === 'object') {
        const kvs = Object.entries(data).map(([k, v]) => {
            const val = (typeof v === 'object' && v !== null) ? JSON.stringify(v) : String(v);
            return `<div class="ws-mem-kv"><span class="ws-mem-key">${escHtml(k)}</span><span class="ws-mem-val">${escHtml(val)}</span></div>`;
        }).join('');
        return kvs;
    }
    return `<div class="ws-mem-row"><span>${escHtml(String(data))}</span></div>`;
}

// v3：从当前记忆书读该角色的 v3 记忆库条目，返回紧凑 HTML（五层美化渲染；始终显示模块，空则占位）
// v7.4：折叠状态持久化——details 的 open 跟随 expandedSections['mem_' + charName]（发送消息/重建面板后不再自动收起）
export function getCharacterMemoryHtml(charName) {
    try {
        if (!memBook || !memData || !charName) return '';
        const entry = v3EntryFor(charName);
        if (!entry) return '';
        // 解析 JSON（坏则标记异常，不静默）
        let mem = null, jsonBroken = false;
        const m = String(entry.content || '').match(/```json\s*([\s\S]*?)```/);
        if (m) {
            try { mem = JSON.parse(m[1]); } catch (e) { mem = null; jsonBroken = true; }
        } else {
            jsonBroken = true;
        }
        const layerDefs = [['🪪', '身份锚点'], ['📜', '事件叙事'], ['💗', '情感纹理'], ['📚', '知识图谱'], ['🎯', '未完成']];
        const sections = [];
        if (mem && typeof mem === 'object' && !Array.isArray(mem)) {
            for (const [icon, ln] of layerDefs) {
                if (mem[ln] != null && mem[ln] !== '' && !(Array.isArray(mem[ln]) && mem[ln].length === 0)) {
                    sections.push([icon, ln, renderLayerHtml(mem[ln])]);
                }
            }
        }
        // v7.4：读持久化展开状态（v7.5.10：默认折叠——只有显式开过的才展开；原 undefined 视为展开导致每次重渲染都摊开，哥哥实测「关闭了又展开」）
        const memOpen = (typeof window !== 'undefined' && window.__wsExpandedMem)
            ? window.__wsExpandedMem[charName] === true
            : false;
        // v7.5.14：details 带 data-mem-key（精确的 charName）——toggle 记录/渲染读取 key 严格一致，杜绝文本前缀(⭐)导致的状态丢失
        let html = `<details class="ws-mem-block" data-mem-key="${escHtml(charName)}" ${memOpen ? 'open' : ''}><summary class="ws-mem-summary">🧠 记忆 <span class="ws-mem-count">${sections.length ? sections.length + '层' : '空'}</span></summary><div class="ws-mem-body">`;
        if (jsonBroken) {
            html += `<div class="ws-mem-empty">（记忆数据格式异常——等记忆管理专家修复）</div>`;
        } else if (sections.length) {
            for (const [icon, label, body] of sections) {
                html += `<div class="ws-mem-sec"><div class="ws-mem-label">${icon} ${label}</div>${body}</div>`;
            }
        } else {
            html += `<div class="ws-mem-empty">（暂无记忆——重要剧情发生后会自动记录）</div>`;
        }
        html += '</div></details>';
        return html;
    } catch (e) {
        console.warn('[Memory] 记忆模块渲染失败:', e);
        return '';
    }
}

// ============================================================
// 聊天切换激活：同一本书内，按聊天分组隔离记忆（哥哥拍板方案）
// 当前聊天的条目 → 激活（disable=false）；其他聊天的条目 → 取消激活（disable=true，不注入）
// 旧格式条目（无 chatTag，历史遗留）也禁用——记忆不跨聊天
// ============================================================
export async function activateCurrentChatMemory() {
    if (!memBook || !memData) return false;
    try {
        const cur = chatTag();
        let changed = false;
        for (const [uid, e] of Object.entries(memData.entries)) {
            if (!e.group || !e.group.startsWith(GROUP_TAG)) continue;
            const tag = chatTagOfGroup(e.group);
            // v3（哥哥拍板不迁移）：无 chatTag 的旧格式条目直接删（不再收养）
            if (tag === null) {
                delete memData.entries[uid];
                changed = true;
                console.log('[Memory] 🧹 删除旧格式条目:', e.group);
                continue;
            }
            // v4.10.1：其他聊天的空桶 → 直接删除（防"莫名其妙多出3个关闭的记忆"堆积）
            if (tag !== cur && !hasMemBody(e)) {
                delete memData.entries[uid];
                changed = true;
                continue;
            }
            // v3（哥哥拍板不迁移）：三桶一律删——当前聊天的（有无内容都删）、其他聊天的也删
            {
                const parts = e.group.split(':');
                const kind = parts.length >= 4 ? parts[3] : (parts[2] || '');
                if (kind === KIND.CORE || kind === KIND.RECENT || kind === KIND.BONDS) {
                    delete memData.entries[uid];
                    changed = true;
                    continue;
                }
            }
            const shouldDisable = (tag !== cur);
            if (!!e.disable !== shouldDisable) {
                e.disable = shouldDisable;
                changed = true;
            }
        }
        if (changed) { await refreshMemDataBeforeSave(); await saveWorldInfo(memBook, memData, true); }
        return changed;
    } catch (e) {
        console.error('[Memory] 激活当前聊天记忆失败:', e);
        return false;
    }
}

// ============================================================
// v3 单条目记忆库（方案 v3：一角色×一聊天 = 一条，JSON 五层）
// LLM 输出 memory.json 内容，扩展只做技术活（M1 存储层：建条目；M2 接入解析）
// group = statspanel:{角色}:{chatTag}:mem —— 天然兼容现有激活/删除/收养逻辑
// ============================================================
const V3_KIND = 'mem';
const V3_KEYS = ['记忆', '记得', '之前', '上次'];   // 通用触发词（角色名进 key[0]）
function v3GroupFor(npcName) { return GROUP_TAG + npcName + ':' + chatTag() + ':' + V3_KIND; }
function v3EntryFor(npcName) {
    if (!memData?.entries) return null;
    const g = v3GroupFor(npcName);
    for (const e of Object.values(memData.entries)) if (e.group === g) return e;
    return null;
}
/** 建 v3 记忆库条目（标题 + 空 JSON；内容由 LLM 在 M2 起维护） */
export function ensureV3MemEntry(npcName) {
    if (!memBook || !memData || !memEnabled || !npcName) return false;
    try {
        if (v3EntryFor(npcName)) return false;
        const entry = createWorldInfoEntry(memBook, memData);
        if (!entry) return false;
        entry.group = v3GroupFor(npcName);
        entry.comment = `【${npcName}】记忆库 | ${COMMENT_TAG}`;
        entry.content = `# 这是${npcName}关于{{user}}的记忆库\n\`\`\`json\n{}\n\`\`\``;
        entry.key = [npcName, ...V3_KEYS];
        entry.constant = false;
        entry.order = 1000;
        entry.position = 0;
        entry.depth = 4;
        entry.probability = 100;
        entry.useProbability = true;
        refreshMemDataBeforeSave().then(() => saveWorldInfo(memBook, memData, true));
        console.log('[Memory] 🆕 v3 记忆库条目已建:', npcName);
        return true;
    } catch (e) { console.error('[Memory] v3 建记忆库失败:', e); return false; }
}

/** 清理旧三桶（哥哥拍板：不做迁移，旧三桶直接删干净——v3 单条目已接管，测试阶段不要旧数据） */
function cleanupLegacyBuckets(npcName) {
    if (!memData?.entries || !npcName) return;
    let changed = false;
    for (const kind of [KIND.CORE, KIND.RECENT, KIND.BONDS]) {
        const e = findEntry(npcName, kind);
        if (!e) continue;
        for (const [uid, en] of Object.entries(memData.entries)) {
            if (en === e) { delete memData.entries[uid]; changed = true; break; }
        }
        console.log('[Memory] 🧹 删除旧三桶:', npcName, kind);
    }
    if (changed) refreshMemDataBeforeSave().then(() => saveWorldInfo(memBook, memData, true));
}

/** 归属解析：强记忆无状态块，从最近 AI 消息的状态块找 npc（最后一个出现的） */
function resolveStrongMemoryOwner() {
    try {
        for (let i = chat.length - 1; i >= 0; i--) {
            const mes = chat[i];
            if (!mes || mes.is_user || !mes.mes) continue;
            const diff = extractDiffFromText(mes.mes);
            const npc = findFirstNpcInDiff(diff);
            if (npc) return npc;
        }
    } catch (e) { }
    return null;
}

/** v3 强记忆：用户直接说「记住xxx」→ 扩展捕获原文，进事件叙事（importance 5）。
 *  归属 = 当前活跃角色；容量超限仍写入（用户指令优先）+ toastr 提示。 */
export async function addStrongMemory(userText) {
    if (!userText || !memBook || !memData || !memEnabled) return null;
    try {
        const m = userText.match(/(?:记住了|别忘了|记一下|好好记住|永远记住|你要记得|记住|记好|记着|别忘)[：:，,\s]*(.+)/u);
        if (!m || !m[1]) return null;
        const content = String(m[1]).trim().replace(/[。！!？?]$/, '');
        if (!content) return null;
        const who = resolveStrongMemoryOwner();
        if (!who) {
            console.warn('[Memory] 强记忆：无活跃角色可归属，跳过:', content);
            return null;
        }
        let entry = v3EntryFor(who);
        if (!entry) { ensureV3MemEntry(who); entry = v3EntryFor(who); }
        if (!entry) return null;
        // 解析现有 JSON（坏则从空开始——强记忆优先保）
        let mem;
        try {
            const jm = entry.content.match(/```json\s*([\s\S]*?)```/);
            mem = jm ? JSON.parse(jm[1]) : {};
        } catch (e) { mem = {}; }
        if (typeof mem !== 'object' || Array.isArray(mem) || mem === null) mem = {};
        if (!Array.isArray(mem['事件叙事'])) mem['事件叙事'] = [];
        mem['事件叙事'].push({ when: today().slice(5), what: content, importance: 5 });
        const jsonStr = JSON.stringify(mem, null, 2);
        const cap = memSettings.cap ?? 2200;
        const textLen = jsonStr.replace(/[\s{}[\],:"\\]/g, '').length;
        entry.content = `# 这是${who}关于{{user}}的记忆库\n\`\`\`json\n${jsonStr}\n\`\`\``;
        entry.constant = true;
        await refreshMemDataBeforeSave();
        await saveWorldInfo(memBook, memData, true);
        try {
            if (textLen > cap) toastr.warning(`🧠 已记住：${content}（记忆 ${textLen}/${cap} 字，建议调大容量）`, '记忆');
            else toastr.info(`🧠 已记住：${content}`, '记忆');
        } catch (e) { }
        if (typeof window.__wsRenderMem === 'function') window.__wsRenderMem();
        console.log(`[Memory] 🧠 强记忆已记录 → ${who}: ${content}`);
        return who;
    } catch (e) {
        console.error('[Memory] 强记忆失败:', e);
        return null;
    }
}

/** v3 总结：提取第三个块 {"summary":...}（不混淆 state/memory 块——只有顶层含 summary 键才匹配） */
export function extractSummaryOps(text) {
    if (!text || typeof text !== 'string') return null;
    const re = /```(?:json)?\s*(\{[\s\S]*?\})\s*```/g;
    let match, found = null;
    while ((match = re.exec(text)) !== null) {
        try {
            const d = JSON.parse(match[1].replace(/,\s*([}\]])/g, '$1'));
            if (d && typeof d === 'object' && 'summary' in d) found = d.summary;
        } catch (e) { /* 坏块忽略 */ }
    }
    return found;   // 字符串=小总结；对象=大总结
}

/** v3 总结处理：小总结 → recent 条目 + 隐藏楼层；大总结 → review 条目 + recent 重置 + 隐藏楼层 */
async function hideOldMessages() {
    try {
        const ctx = getContext();
        const chatArr = ctx.chat;
        if (!Array.isArray(chatArr) || chatArr.length < 4) return;
        const keep = memSettings.keepRecent ?? 10;
        const hideTo = Math.max(0, chatArr.length - keep - 1);
        let start = 0;
        while (start <= hideTo && chatArr[start] && chatArr[start].is_system) start++;
        if (start <= hideTo) {
            const { hideChatMessageRange } = await import('../../../../scripts/chats.js');
            await hideChatMessageRange(start, hideTo, false);
            // 2026-08-14：记录隐藏范围（供消息级快照回退 unhide）——关联当前处理的消息
            registerHiddenRange(start, hideTo, curProcessingMesId);
            console.log('[Memory] 🗜️ 总结后隐藏旧楼层', start, '~', hideTo, '保留最近', keep, '条');
        }
    } catch (e) { console.warn('[Memory] 隐藏楼层失败:', e); }
}

export async function processSummary(ops) {
    if (ops === null || ops === undefined || !memBook || !memData || !memEnabled) return null;
    const isBig = typeof ops === 'object' && !Array.isArray(ops);
    const kind = isBig ? 'review' : 'recent';
    const g = GROUP_TAG + '__summary__' + ':' + chatTag() + ':' + kind;
    try {
        let entry = Object.values(memData.entries).find(e => e.group === g);
        if (!entry) {
            entry = createWorldInfoEntry(memBook, memData);
            if (!entry) return null;
            entry.group = g;
            entry.key = isBig ? ['总结', '剧情回顾', '剧情', '之前', '上次'] : ['最近剧情', '剧情', '总结'];
            entry.constant = true;
            entry.order = 1001;
            entry.depth = 4;
        }
        entry.content = isBig
            ? `# 剧情大总结\n\`\`\`json\n${JSON.stringify(ops, null, 2)}\n\`\`\``
            : `# 最近剧情\n${String(ops)}`;
        if (isBig) {
            // 大总结后：recent 重置
            const rg = GROUP_TAG + '__summary__' + ':' + chatTag() + ':recent';
            const re = Object.values(memData.entries).find(e => e.group === rg);
            if (re) re.content = '# 最近剧情\n（已压缩进大总结）';
        }
        await refreshMemDataBeforeSave();
        await saveWorldInfo(memBook, memData, true);
        await hideOldMessages();
        return isBig ? 'big' : 'mini';
    } catch (e) {
        console.error('[Memory] 总结处理失败:', e);
        return null;
    }
}
// 角色出现时自动建记忆桶（核心/近期/羁绊三个空条目，LLM 写入前就能看到结构）
// 桶头部说明（哥哥拍板：建桶时 content 就带"这是xx角色的xxx"说明，写入时共用）
function bucketHeader(charName, kind) {
    if (kind === KIND.CORE) return `这是${charName}角色的核心记忆（长期稳定认知）：`;
    if (kind === KIND.RECENT) return `这是${charName}角色的近期动态（自动记录）：`;
    if (kind === KIND.BONDS) return `这是${charName}角色的重要羁绊（刻骨铭心的时刻）：`;
    return '';
}

export function ensureNpcMemoryBuckets(npcName) {
    if (!memBook || !memData || !memEnabled || !npcName) return false;
    try {
        let created = false;
        for (const kind of [KIND.CORE, KIND.RECENT, KIND.BONDS]) {
            const e = findEntry(npcName, kind);
            if (!e) {
                const entry = createWorldInfoEntry(memBook, memData);
                if (!entry) {   // uid 分配失败防御：不中断其他桶
                    console.warn('[Memory] 建桶失败(uid分配):', npcName, kind);
                    continue;
                }
                entry.group = groupFor(npcName, kind);
                entry.comment = `【${npcName}】${kindLabel(kind)} | ${COMMENT_TAG}`;
                entry.content = bucketHeader(npcName, kind);   // 建桶即带说明（哥哥拍板）
                entry.key = [npcName];
                entry.constant = false;
                entry.order = 1000;
                entry.position = 0;
                entry.depth = 4;
                entry.probability = 100;
                entry.useProbability = true;
                created = true;
            }
        }
        // ⚠️ immediately=true 立即落盘：共享防抖可能被后续 saveWorldInfo cancel 导致"内存有文件没有"
        // v6.8.1：本函数非 async（原裸 saveWorldInfo 无 await），refresh 用 .then 链不阻塞
        if (created) refreshMemDataBeforeSave().then(() => saveWorldInfo(memBook, memData, true));
        // 自检：三个桶都在？（哥哥反馈"只建了一个核心记忆"）
        if (created) {
            for (const kind of [KIND.CORE, KIND.RECENT, KIND.BONDS]) {
                if (!findEntry(npcName, kind)) console.warn('[Memory] ⚠️ 建桶后缺失:', npcName, kind);
            }
        }
        return created;
    } catch (e) {
        console.error('[Memory] 自动建记忆桶失败:', e);
        return false;
    }
}

// 完整流程：自动建桶 → 解析 memory 操作 → 应用 → 动态 constant → 摘要计数
export async function processMemoryMessage(message, mesId) {
    if (!message || message.is_user || message.is_system) return;
    // 防重复处理：真正处理时才标记（延迟重试期间不拦）
    if (message._memProcessed) return;
    curProcessingMesId = (mesId !== undefined && mesId !== null) ? mesId : null;
    summaryTrigger = 'none';   // 本轮消息的注入标记已消费（buildProtocol 上轮读走），重置防重复注入

    // 记忆书未就绪（新聊天第一轮：建书是异步的，AI 消息可能先到）→ 延迟重试，不丢记忆
    if (!memEnabled || !memBook || !memData) {
        if (!memBook && (message._memRetry || 0) < 5) {
            message._memRetry = (message._memRetry || 0) + 1;
            setTimeout(() => { processMemoryMessage(message); }, 800);
        }
        return;
    }
    message._memProcessed = true;

    // 自动补建记忆桶：只按「状态树里实际出现的 npc 角色」建（苏桃/江晚晴/清月师尊…）
    // ⚠️ 绝不按角色卡名建（群像卡"邻居姐姐们"不是角色！）——哥哥拍板
    // ⚠️ v4.10.1：玩家名也不是 NPC（修仙书曾出现阿咔咔丶三桶——LLM 误把玩家当初始化对象）
    try {
        const npcNames = typeof window.__wsGetNpcNames === 'function' ? window.__wsGetNpcNames() : [];
        const playerBlock = new Set([String(name1 || '').trim(), '{{user}}', '玩家', 'User', 'user'].filter(Boolean));
        for (const n of npcNames) {
            if (n && n.length >= 1 && !playerBlock.has(n)) {
                ensureV3MemEntry(n);        // v3 单条目记忆库（唯一）
                cleanupLegacyBuckets(n);    // 清空三桶（有内容的保留，M4 迁移合并）
            }
        }
    } catch (e) { }

    // 解析记忆操作（ops 带 for 字段 = 记忆归属角色）
    const ops = extractMemoryOps(message.mes);
    if (ops) {
        await applyMemoryOps(ops, message.name);
    } else {
        // 无记忆操作也翻转 constant（活跃角色集合可能变化）
        await updateActiveConstant(true);
    }

    // v3 总结块解析（第三个块 {"summary":...}——LLM 每轮必输出，空 {} 兜底）
    try {
        const sops = extractSummaryOps(message.mes);
        if (sops && !(typeof sops === 'object' && Object.keys(sops).length === 0)) {
            const r = await processSummary(sops);
            if (r === 'big') { summaryCounter = 0; miniSummaryCount = 0; }
        }
    } catch (e) { console.warn('[Memory] 总结块处理失败:', e); }

    // 总结触发计数（哥哥拍板：小总结每 N 轮触发一次；小总结 20 次后大总结）
    // 本轮设置 trigger → 下一轮生成时 buildProtocol 注入 [SUMMARY]/[SUMMARY NOW] → LLM 输出对应总结块
    summaryCounter++;
    if (summaryCounter >= (memSettings.summaryEvery ?? 20)) {
        summaryCounter = 0;
        miniSummaryCount++;
        summaryTrigger = 'mini';
        if (miniSummaryCount >= BIG_SUMMARY_EVERY) {
            miniSummaryCount = 0;
            summaryTrigger = 'now';
            console.log('[Memory] 📊 第 20 次小总结——下一轮触发大总结压缩');
        } else {
            console.log(`[Memory] 📊 小总结触发（${miniSummaryCount}/${BIG_SUMMARY_EVERY}）——下一轮输出小总结并隐藏楼层`);
        }
    }
}

function onMemChatChanged() {
    // 切聊天：重新检测记忆书（角色可能不同）
    memBook = null;
    memData = null;
    memEnabled = false;
    msgCounter = 0;
    detectAndSetup().then(() => {
        if (typeof window.__wsRenderMem === 'function') window.__wsRenderMem();
    });
}

// ============================================================
// 6. 对话摘要：协作 Summarize，保底自研（安全失败）
// ============================================================
async function maybeSummarize() {
    const ctx = getContext();
    try {
        let summary = null;
        // 尝试协作 ST Summarize 扩展（/summarize 命令，source=main）
        try {
            if (typeof ctx.executeSlashCommandsWithOptions === 'function') {
                const res = await ctx.executeSlashCommandsWithOptions('/summarize quiet=true');
                if (res && String(res).trim()) summary = String(res).trim();
            }
        } catch (e) {
            summary = null;   // 协作失败 → 保底
        }
        // 保底自研：generateQuietPrompt（对象参数！）
        if (!summary) {
            try {
                const res = await generateQuietPrompt({
                    quietPrompt: `请总结最近 ${SUMMARY_EVERY} 轮对话中的关键剧情，输出为要点列表，每条一句话（包含人物、事件、结果）。只输出要点，不要多余说明。`,
                    quietToLoud: false,
                });
                if (res && String(res).trim()) summary = String(res).trim();
            } catch (e) {
                summary = null;
            }
        }
        if (!summary) {
            console.warn('[Memory] 对话摘要失败（安全失败：不隐藏任何内容）');
            return;
        }
        // 沉淀：世界书剧情回顾条目（disable 归档）
        await setReviewEntry(summary);
        // 沉淀：chat_metadata（当前聊天摘要）
        try {
            ctx.chatMetadata.statspanelSummary = { at: chat.length, summary };
            ctx.saveMetadataDebounced();
        } catch (e) { }
        console.log('[Memory] 📝 对话摘要已沉淀 (' + summary.length + ' 字)');
        // TODO(v2): 隐藏最远轮次（interceptor 组装时替换，聊天文件永不删）。
        // 默认关闭，等 M3 启用，防数据风险。
        if (typeof window.__wsRenderMem === 'function') window.__wsRenderMem();
    } catch (e) {
        console.error('[Memory] 摘要流程异常:', e);
    }
}

// ============================================================
// 7. 记忆视图（挂到 statspanel 设置面板）
// ============================================================
export function renderMemoryView(container) {
    if (!container) return;
    let html = '';
    if (!memEnabled || !memBook) {
        html = `<div style="padding:8px;opacity:0.7">🧠 记忆未启用。重新进入角色卡时可在弹窗中开启。</div>`;
        container.innerHTML = html;
        return;
    }
    html += `<div style="padding:4px 0;opacity:0.8;font-size:0.92em">📖 记忆书：<b>${escHtml(memBook)}</b></div>`;
    // v3 容量设置（M2：记忆容量上限，去符号字符数）
    html += `<div style="display:flex;align-items:center;gap:8px;padding:6px 0;border-bottom:1px dashed rgba(255,255,255,0.12)">
        <span style="font-size:0.9em;white-space:nowrap" title="单条记忆库字符上限（除开JSON符号）；LLM输出超限会被拒绝写入并提示精简">🧠 记忆容量</span>
        <input type="range" id="ws-mem-cap" min="500" max="5000" step="100" value="${getMemCap()}" style="flex:1;accent-color:var(--SmartThemeBlurTintColor,#7c5cff)">
        <span id="ws-mem-cap-val" style="font-size:0.9em;width:44px;text-align:right">${getMemCap()}</span>
    </div>`;
    // v3 总结设置（哥哥拍板：小总结每 N 轮 + 隐藏；小总结 20 次后大总结压缩）
    html += `<div style="display:flex;align-items:center;gap:8px;padding:6px 0;border-bottom:1px dashed rgba(255,255,255,0.12)">
        <span style="font-size:0.9em;white-space:nowrap" title="每 N 轮触发小总结（写世界书+隐藏旧楼层）；小总结 20 次后自动大总结压缩">📊 总结周期</span>
        <input type="range" id="ws-sum-every" min="5" max="50" step="5" value="${memSettings.summaryEvery ?? 20}" style="flex:1;accent-color:var(--SmartThemeBlurTintColor,#7c5cff)">
        <span id="ws-sum-every-val" style="font-size:0.9em;width:44px;text-align:right">${memSettings.summaryEvery ?? 20}轮</span>
        <span style="font-size:0.9em;white-space:nowrap;margin-left:8px" title="每次小总结隐藏旧楼层时保留的最近消息条数">保留</span>
        <input type="range" id="ws-sum-keep" min="5" max="30" step="1" value="${memSettings.keepRecent ?? 10}" style="flex:1;accent-color:var(--SmartThemeBlurTintColor,#7c5cff)">
        <span id="ws-sum-keep-val" style="font-size:0.9em;width:34px;text-align:right">${memSettings.keepRecent ?? 10}条</span>
    </div>`;
    if (!memData?.entries) {
        html += `<div style="padding:6px 0;opacity:0.6">（空——角色登场后自动开始积累）</div>`;
        container.innerHTML = html;
        return;
    }
    // v3 展示：一角色一聊天一条（group = statspanel:角色:chatTag:mem）
    const v3Entries = [];
    for (const e of Object.values(memData.entries)) {
        if (!e.group || !e.group.startsWith(GROUP_TAG)) continue;
        if (!e.group.endsWith(':' + V3_KIND)) continue;   // 只显示 v3 记忆库条目
        const parts = e.group.split(':');
        v3Entries.push({ char: parts[1] || '?', entry: e });
    }
    if (!v3Entries.length) {
        html += `<div style="padding:6px 0;opacity:0.6">（角色登场后自动建记忆条目）</div>`;
        container.innerHTML = html;
        return;
    }
    const layerNames = ['身份锚点', '事件叙事', '情感纹理', '知识图谱', '未完成'];
    for (const { char, entry: e } of v3Entries) {
        // 解析 JSON 统计层数
        let mem = null, layerCount = 0, broken = false;
        const m = String(e.content || '').match(/```json\s*([\s\S]*?)```/);
        if (m) {
            try {
                mem = JSON.parse(m[1]);
                if (typeof mem === 'object' && !Array.isArray(mem)) {
                    layerCount = layerNames.filter(ln => mem[ln] != null && mem[ln] !== '' && !(Array.isArray(mem[ln]) && mem[ln].length === 0)).length;
                }
            } catch (err) { broken = true; }
        } else { broken = true; }
        const badge = e.constant ? '<span style="color:#6f6">●</span>' : (e.disable ? '<span style="color:#999">○归档</span>' : '<span style="color:#f90">○触发</span>');
        html += `<div style="margin:6px 0 2px;font-weight:bold">👤 ${escHtml(char)} <span style="opacity:0.6;font-weight:normal;font-size:0.85em">${layerCount}层${broken ? ' ⚠️数据异常' : ''}</span></div>`;
        html += `<div style="margin:3px 0 6px 10px;padding:5px 8px;border-left:2px solid var(--SmartThemeBorderColor,#444);font-size:0.9em">
            <div>${badge} 🧠 记忆库 <span style="opacity:0.5">(${String(e.content || '').length}字)</span></div>`;
        if (mem && typeof mem === 'object' && !Array.isArray(mem)) {
            const previewLayers = layerNames.filter(ln => mem[ln] != null && mem[ln] !== '' && !(Array.isArray(mem[ln]) && mem[ln].length === 0)).slice(0, 3);
            for (const ln of previewLayers) {
                const txt = typeof mem[ln] === 'string' ? mem[ln] : JSON.stringify(mem[ln]);
                html += `<div style="opacity:0.8;margin-top:2px"><span style="opacity:0.6">${ln}：</span>${escHtml(String(txt).slice(0, 60))}${String(txt).length > 60 ? '…' : ''}</div>`;
            }
        } else if (broken) {
            html += `<div style="opacity:0.8;color:#f88">⚠️ 数据格式异常——等记忆管理专家修复</div>`;
        } else {
            html += `<div style="opacity:0.6">（暂无记忆内容）</div>`;
        }
        html += '</div>';
    }
    html += `<div style="margin-top:8px;opacity:0.7;font-size:0.88em">💡 详细编辑：聊天设置 → 世界信息 → ${escHtml(memBook)}</div>`;
    container.innerHTML = html;
    // v3 容量滑杆绑定（每次渲染都绑——容器是重建的）
    try {
        const capEl = container.querySelector('#ws-mem-cap');
        if (capEl) capEl.oninput = () => {
            memSettings.cap = Number(capEl.value);
            saveMemSettings();
            const v = container.querySelector('#ws-mem-cap-val');
            if (v) v.textContent = capEl.value;
        };
        const sumEl = container.querySelector('#ws-sum-every');
        if (sumEl) sumEl.oninput = () => {
            memSettings.summaryEvery = Number(sumEl.value);
            saveMemSettings();
            const v = container.querySelector('#ws-sum-every-val');
            if (v) v.textContent = sumEl.value + '轮';
        };
        const keepEl = container.querySelector('#ws-sum-keep');
        if (keepEl) keepEl.oninput = () => {
            memSettings.keepRecent = Number(keepEl.value);
            saveMemSettings();
            const v = container.querySelector('#ws-sum-keep-val');
            if (v) v.textContent = keepEl.value + '条';
        };
    } catch (e) { }
}

// 提供给 index.js 的 npc 名（动态 constant 用）
export function getNpcNamesForMemory() {
    try {
        return typeof window.__wsGetNpcNames === 'function' ? window.__wsGetNpcNames() : [];
    } catch (e) { return []; }
}

// 提供给 index.js：v3 记忆容量上限（字符，去符号）与上次写入失败原因（注入提示用）
export function getMemCap() { return memSettings.cap ?? 2200; }
export function getLastMemError() { return lastMemError; }
export function getSummaryTrigger() { return summaryTrigger; }   // v3 总结：buildProtocol 读取注入 [SUMMARY]/[SUMMARY NOW]

// 手动触发总结（设置面板按钮：下一轮 LLM 输出大总结压缩）
export async function manualSummarize() {
    summaryTrigger = 'now';
    console.log('[Memory] 📊 手动触发大总结——下一轮生成时注入 [SUMMARY NOW]');
    return 'ok';
}

// ============================================================
// 回退快照支持（2026-08-14：哥哥拍板「整份快照」+ swipe 回退重放方案A）
// index.js 在每条 AI 消息落地时调 getMemorySnapshot() 存档，
// MESSAGE_DELETED / MESSAGE_SWIPED 时调 restoreMemorySnapshot() 恢复。
// ============================================================

/** 整份记忆快照：世界书名 + 全部条目深拷贝。未初始化/未启用返回 null */
export function getMemorySnapshot() {
    try {
        if (!memBook || !memData?.entries) return null;
        return {
            book: memBook,
            entries: JSON.parse(JSON.stringify(memData.entries)),
        };
    } catch (e) {
        console.warn('[Memory] 快照失败:', e);
        return null;
    }
}

/** 恢复整份记忆快照：校验书匹配 → entries 恢复 → 磁盘合并 → 落盘。
 *  返回 true 表示恢复成功；书不匹配/快照空返回 false（不落盘） */
export async function restoreMemorySnapshot(snap) {
    try {
        if (!snap || !snap.book || !snap.entries || !memBook || !memData) return false;
        if (snap.book !== memBook) {
            console.warn('[Memory] 快照书不匹配，跳过恢复:', snap.book, '≠', memBook);
            return false;
        }
        memData.entries = JSON.parse(JSON.stringify(snap.entries));
        await refreshMemDataBeforeSave();
        await saveWorldInfo(memBook, memData, true);
        console.log('[Memory] ↺ 记忆快照已恢复（entries:', Object.keys(snap.entries).length, '条）');
        return true;
    } catch (e) {
        console.error('[Memory] 快照恢复失败:', e);
        return false;
    }
}

/** 记录本消息触发的总结隐藏楼层（hideOldMessages 内调用） */
export function registerHiddenRange(start, end, mesId) {
    hiddenRanges.push({ start, end });
    if (mesId !== undefined && mesId !== null) lastHiddenByMes = mesId;
}

/** 取走当前隐藏楼层记录（供快照存档），并清空（避免下条消息重复携带） */
export function takeHiddenRanges() {
    const ranges = hiddenRanges;
    hiddenRanges = [];
    return ranges;
}

/** 恢复隐藏楼层（unhide）——回退时把总结隐藏的楼层重新显示出来 */
export async function restoreHiddenRanges(ranges) {
    try {
        if (!Array.isArray(ranges) || !ranges.length) return;
        const { hideChatMessageRange } = await import('../../../../scripts/chats.js');
        for (const r of ranges) {
            if (r && typeof r.start === 'number' && typeof r.end === 'number') {
                await hideChatMessageRange(r.start, r.end, true);
                console.log('[Memory] ↺ 恢复隐藏楼层', r.start, '~', r.end);
            }
        }
    } catch (e) {
        console.warn('[Memory] 恢复隐藏楼层失败:', e);
    }
}

/** 记录某消息快照时隐藏楼层的关联（index.js 调用） */
export function getLastHiddenByMes() { return lastHiddenByMes; }
export function clearLastHiddenByMes() { lastHiddenByMes = null; }
