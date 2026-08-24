// ============================================================
// WorldState 世界状态引擎 v2.0（模块化）
// 模块可开关 + 多世界类型 + 多角色/随机NPC兼容 + 双级折叠UI
// 配置来源：扩展设置(localStorage) + 角色卡 data.extensions.statspanel
// ============================================================

import {
    eventSource,
    event_types,
    chat,
    characters,
    this_chid,
    getCurrentChatId,
    name1,
    getThumbnailUrl,
    getRequestHeaders,
    saveSettingsDebounced,
} from '../../../../script.js';
import { extension_settings } from '../../../../scripts/extensions.js';
import { user_avatar } from '../../../../scripts/personas.js';
import { system_message_types } from '../../../../scripts/system-messages.js';
import { initMemory, processMemoryMessage, renderMemoryView, manualSummarize, getCharacterMemoryHtml, getCharacterMemoryCount, getMemCap, getLastMemError, addStrongMemory, getSummaryTrigger, getMemorySnapshot, restoreMemorySnapshot, takeHiddenRanges, restoreHiddenRanges, getLastHiddenByMes, clearLastHiddenByMes } from './memory-engine.js';

const MODULE = 'statspanel';

/**
 * 上传图片到 ST 服务器文件目录（data/default-user/files/，与角色卡同位置）
 * 返回 /user/files/xxx.png URL（用户本地磁盘，换浏览器不丢、可备份、无容量限制）
 */
async function uploadImgToServer(dataUrl, fileName) {
    try {
        // ST 的 /api/files/upload 期望纯 base64（无 data:...;base64, 前缀）！
        // 前缀里的字母也是合法 base64，直接传会被解码成垃圾字节污染文件头
        const pureBase64 = String(dataUrl).includes(',') ? String(dataUrl).split(',')[1] : String(dataUrl);
        const res = await fetch('/api/files/upload', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ name: fileName, data: pureBase64 }),
        });
        if (!res.ok) {
            console.warn('[WorldState] 图片上传失败:', res.status, await res.text());
            return null;
        }
        const j = await res.json();
        return j.path || null;   // '/user/files/xxx.png'
    } catch (e) {
        console.warn('[WorldState] 图片上传异常:', e.message);
        return null;
    }
}

/** 删除服务器文件（换头像/清立绘时清理） */
async function deleteServerFile(url) {
    try {
        if (typeof url !== 'string' || (!url.startsWith('/user/files/') && !url.startsWith('/files/'))) return;
        await fetch('/api/files/delete', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ path: url }),
        });
    } catch (e) { /* 忽略 */ }
}

/** 生成唯一文件名（ST 只允许字母数字 _ -，中文必须转掉） */
function imgFileName(kind, npcKey) {
    const cid = (getCurrentChatId() || 'g').replace(/[^\w\-]/g, '_').slice(0, 20);
    // 中文等非 ASCII 字符 → 简单哈希，保证文件名合法
    const tagRaw = String(npcKey || 'x');
    let tag = tagRaw.replace(/[^\w\-]/g, '');
    if (!tag) {
        let h = 0;
        for (let i = 0; i < tagRaw.length; i++) h = (h * 31 + tagRaw.charCodeAt(i)) >>> 0;
        tag = 'h' + h.toString(36);
    }
    tag = tag.slice(0, 12);
    return `statspanel_${kind}_${cid}_${tag}_${Date.now().toString(36).slice(-6)}.png`;
}

/** 图片 IndexedDB 库（容量远超 localStorage，多角色立绘/头像随便存） */
const IMG_DB = {
    db: null,
    open() {
        return new Promise((resolve) => {
            if (this.db) return resolve(this.db);
            try {
                const req = indexedDB.open('statspanel_images', 2);
                req.onupgradeneeded = () => {
                    if (!req.result.objectStoreNames.contains('images')) req.result.createObjectStore('images');
                    if (!req.result.objectStoreNames.contains('states')) req.result.createObjectStore('states');
                };
                req.onsuccess = () => { this.db = req.result; resolve(this.db); };
                req.onerror = () => resolve(null);
            } catch (e) { resolve(null); }
        });
    },
    async set(key, dataUrl) {
        const db = await this.open();
        if (!db) return false;
        return new Promise((res) => {
            try {
                const tx = db.transaction('images', 'readwrite');
                tx.objectStore('images').put(dataUrl, key);
                tx.oncomplete = () => res(true);
                tx.onerror = () => res(false);
            } catch (e) { res(false); }
        });
    },
    async get(key) {
        const db = await this.open();
        if (!db) return null;
        return new Promise((res) => {
            try {
                const rq = db.transaction('images').objectStore('images').get(key);
                rq.onsuccess = () => res(rq.result || null);
                rq.onerror = () => res(null);
            } catch (e) { res(null); }
        });
    },
    async del(key) {
        const db = await this.open();
        if (!db) return;
        try { db.transaction('images', 'readwrite').objectStore('images').delete(key); } catch (e) { }
    },
    /** 超大状态存 IndexedDB（states 库，500MB+，localStorage 只留标记） */
    async putState(chatId, stateObj) {
        const db = await this.open();
        if (!db) return false;
        return new Promise((res) => {
            try {
                const tx = db.transaction('states', 'readwrite');
                tx.objectStore('states').put(stateObj, 'st_' + chatId);
                tx.oncomplete = () => res(true);
                tx.onerror = () => res(false);
            } catch (e) { res(false); }
        });
    },
    async getState(chatId) {
        const db = await this.open();
        if (!db) return null;
        return new Promise((res) => {
            try {
                const rq = db.transaction('states').objectStore('states').get('st_' + chatId);
                rq.onsuccess = () => res(rq.result || null);
                rq.onerror = () => res(null);
            } catch (e) { res(null); }
        });
    },
};
/** 图片 key 生成（按聊天隔离） */
function imgKey(kind, npcKey) {
    const cid = getCurrentChatId() || 'g';
    return kind + '_' + cid.slice(0, 24) + '_' + (npcKey || '');
}
/** 判断是 IndexedDB key（c_/p_/b_ 开头；/files/ URL 和 data: 都直接当 src 用） */
function isImgKey(v) {
    return typeof v === 'string' && !v.startsWith('data:image') && !v.startsWith('/user/files/') && !v.startsWith('/files/') && /^[cpb]_/.test(v);
}

const LS_PREFIX = 'statspanel_state_';
const LS_SETTINGS = 'statspanel_settings';
const INJECT_NAME = '世界状态';

// ============================================================
// 设置（全局，localStorage）
// ============================================================
const DEFAULT_SETTINGS = {
    worldType: 'auto',          // auto | xianxia | urban | apocalypse | fantasy | wuxia | scifi | palace | academy | modern | generic
    playerGender: 'auto',       // auto | male | female
    formatCheck: 'strict',      // v7.3 状态块格式校验：strict（全查）/ loose（只查有无状态块）/ off（关闭）
    d20: {                      // v7.5.22 D20检定模式（学自MVU规则引擎）：关键判定掷骰由解析端生成/校验，模型不可手滑
        on: false,              // 总开关（设置→常规→D20检定）
        defaultDC: 12,          // 模型未给 DC 时的默认难度
        minDC: 5, maxDC: 25,    // DC 锁定范围（越界钳制）
    },
    fieldGroups: { appearance: { '私密': false } },   // v7.5 组级字段开关：undefined=开，false=关；NSFW 组默认关
    modules: {
        world: true,            // 世界信息
        player: true,           // 玩家核心
        player_status: true,    // 玩家状态
        inventory: true,        // 背包
        npc_core: true,         // 角色核心
        npc_list: true,         // NPC列表
        quick_actions: true,    // 快捷操作
        world_events: false,    // 世界事件
        factions: false,        // 势力关系
        growth: false,          // 成长系统
        reputation: false,      // 声望
        currency: false,        // 货币细分
        multi_affection: false, // 多维好感
        appearance: false,      // 外貌身材（含私密字段，NSFW 默认关）
        taming: false,          // 调教
        outfit: false,          // 服装
        equipment: false,       // 装备
        physiology: false,      // 生理健康
        effects: false,         // 状态效果
        bondage: false,         // 束缚道具
        fluids: false,          // 体液
        sex_exp: false,         // 性经验
        pregnancy: false,       // 孕期
        npc_inventory: false,   // 角色背包
        secrets: false,         // 秘密伏笔
        bloodline: false,       // 血脉体质
        story_progress: false,  // 剧情进度
        history: false,         // 状态历史
    },
    customFields: [],   // 自定义字段：[{path, label, type: bar|num|text|status, init, max, icon}]
    fieldOverrides: {}, // 模块字段覆盖表：{模块key: [{key, label, desc, min, max, step}]}（用户编辑内置模块字段）
    customModules: [],  // 自定义模块：[{id, name, icon, target: npc|player|world, fields: [{key, label, desc, min, max, step}]}]
    moduleOrder: null,  // 模块渲染顺序：[模块key...]（null=默认顺序）
    appearance: {
        accent: '#7c5cff',    // 主题色
        bg: null,             // 面板背景图 (base64)
        playerAvatar: null,   // 自定义玩家头像 (base64)，空则用 ST 用户头像
        x: null, y: null,     // 面板位置（拖动）
        w: 330, h: null,      // 面板尺寸（缩放）
        scaleRatio: '9:16',   // 比例预设
        bgOpacity: 0.55,      // 面板背景压暗不透明度（0~1，越大背景越暗、文字越清晰；图越不明显）
        bodyLength: '800',    // ✍️ 正文字数预设（400/800/1600/custom，默认 800）
        bodyLengthCustom: 800, // ✍️ 自定义正文字数
    },
};

// ============================================================
// 世界类型
// ============================================================
const WORLD_TYPES = {
    auto:     { name: '自动' },
    xianxia:  { name: '修仙', player: { cultivation: '凡人', realm_progress: 0, hp: 100, mp: 50, gold: 100, gold_label: '灵石' }, protocol: 'player.* 玩家：cultivation 境界 / realm_progress 突破进度(0-100) / hp 气血 / mp 灵力 / gold 灵石' },
    urban:    { name: '都市', player: { job: '无业', hp: 100, money: 100, money_label: '金钱' }, protocol: 'player.* 玩家：job 职业 / hp / money 金钱' },
    apocalypse:{ name: '末世', player: { hp: 100, supplies: 50, supplies_label: '物资', threat: 10, threat_label: '威胁度' }, protocol: 'player.* 玩家：hp / supplies 物资 / threat 威胁度(0-100)' },
    fantasy:  { name: '奇幻', player: { race: '人类', hp: 100, mp: 50, gold: 100, gold_label: '金币' }, protocol: 'player.* 玩家：race 种族 / hp / mp / gold 金币' },
    wuxia:    { name: '武侠', player: { martial: '不入流', hp: 100, neili: 50, neili_label: '内力', silver: 100, silver_label: '银两' }, protocol: 'player.* 玩家：martial 武学境界 / hp / neili 内力 / silver 银两' },
    scifi:    { name: '星际', player: { rank: '新兵', hp: 100, energy: 100, energy_label: '能量', credits: 100, credits_label: '信用点' }, protocol: 'player.* 玩家：rank 军衔 / hp / energy 能量 / credits 信用点' },
    palace:   { name: '宫廷', player: { rank: '白身', hp: 100, influence: 10, influence_label: '权势', silver: 100, silver_label: '银两' }, protocol: 'player.* 玩家：rank 身份 / hp / influence 权势(0-100) / silver 银两' },
    academy:  { name: '学院', player: { grade: '一年级', hp: 100, stamina: 100, stamina_label: '体力', money: 100, money_label: '零花钱' }, protocol: 'player.* 玩家：grade 年级 / hp / stamina 体力 / money 零花钱' },
    modern:   { name: '现代日常', player: { job: '自由人', hp: 100, money: 100, money_label: '存款' }, protocol: 'player.* 玩家：job 职业 / hp / money 存款' },
    generic:  { name: '通用', player: { hp: 100, gold: 100, gold_label: '金币' }, protocol: 'player.* 玩家：hp / gold 金币' },
};

// ============================================================
// 模块定义（协议片段 + 初始字段 + schema）
// ============================================================
const MODULES = {
    world: {
        name: '世界信息', icon: '🌍', on: true,
        fields: { time: '辰时', location: '未知', weather: '晴', season: '春', day: 1 },
        protocol: 'world.* 世界：【时间】time 时辰 / 【地点】location 地点 / 【天气】weather 天气 / 【季节】season 季节 / 【天数】day 天数',
        schema: { 'world.day': { type: 'int', min: 1 } },
        groups: { '时间': ['time'], '地点': ['location'], '天气': ['weather'], '季节': ['season'], '天数': ['day'] },
    },
    player: {
        name: '玩家核心', icon: '🧙', on: true, type: 'worldType',
        protocol: '',  // 由世界类型生成
    },
    player_status: {
        name: '玩家状态', icon: '⚡', on: true,
        fields: { stamina: 100, energy: 100, satiety: 100, fatigue: 0 },
        protocol: 'player.* 玩家状态：【体力】stamina(0-100) / 【精力】energy(0-100) / 【饱食】satiety(0-100) / 【疲劳】fatigue(0-100)',
        schema: { 'player.stamina': { type: 'int', min: 0, max: 100 }, 'player.energy': { type: 'int', min: 0, max: 100 }, 'player.satiety': { type: 'int', min: 0, max: 100 }, 'player.fatigue': { type: 'int', min: 0 } },
        groups: { '体力': ['stamina'], '精力': ['energy'], '饱食': ['satiety'], '疲劳': ['fatigue'] },
    },
    inventory: {
        name: '背包', icon: '🎒', on: true, type: 'inventory',
        protocol: 'inventory.<物品名> 背包物品（数字计数），如 inventory.回气丹',
    },
    npc_core: {
        name: '角色核心', icon: '👤', on: true,
        fields: { name: '', race: '人类', gender: '', age: 0, affection: 50, mood: 'calm', relationship: '陌生' },
        protocol: 'npc_<名字>.* 角色：name 姓名 / race 种族(人类/花妖/兽娘/精灵等，有尾巴的种族调教含tail) / gender 性别 / age 年龄 / affection 好感度(0-100) / mood 心情 / relationship 关系(陌生/熟悉/暧昧/恋人/已婚)',
        schema: { 'npc_*.affection': { type: 'int', min: 0, max: 100 } },
    },
    npc_list: { name: 'NPC列表', icon: '👥', on: true, type: 'list', protocol: '' },
    quick_actions: { name: '快捷操作', icon: '⚙️', on: true, type: 'actions', protocol: '' },
    world_events: {
        name: '世界事件', icon: '📯', on: false,
        fields: {}, protocol: 'world_events 世界事件：add 用 {"add":{"world_events.<事件名>":1}}，del 移除',
    },
    factions: {
        name: '势力关系', icon: '🏛️', on: false,
        fields: {}, protocol: 'factions.<势力名> 势力好感(0-100)：inc 增减',
        schema: { 'factions.*': { type: 'int', min: 0, max: 100 } },
    },
    growth: {
        name: '成长系统', icon: '📈', on: false,
        fields: { level: 1, exp: 0, skills: [] },
        protocol: 'player.* 成长：level 等级 / exp 经验 / skills 技能数组（add 添加技能名）',
        schema: { 'player.level': { type: 'int', min: 1 } },
    },
    reputation: {
        name: '声望', icon: '🌟', on: false,
        fields: { fame: 0, morality: 0 },
        protocol: 'player.* 声望：fame 名望(-100~100) / morality 善恶值(-100~100)',
        schema: { 'player.fame': { type: 'int', min: -100, max: 100 }, 'player.morality': { type: 'int', min: -100, max: 100 } },
    },
    currency: {
        name: '货币细分', icon: '🪙', on: false,
        fields: {}, protocol: 'currency.<币种> 多货币计数，如 currency.贡献点',
    },
    multi_affection: {
        name: '多维好感', icon: '💗', on: false,
        fields: { family: 0, friendship: 0, love: 0, lust: 0 },
        protocol: 'npc_<名>.affections 多维好感(各0-100)：【亲情】family / 【友情】friendship / 【爱情】love / 【性欲】lust',
        schema: { 'npc_*.affections.*': { type: 'int', min: 0, max: 100 } },
        groups: { '亲情': ['family'], '友情': ['friendship'], '爱情': ['love'], '性欲': ['lust'] },
    },
    taming: {
        name: '调教', icon: '🔗', on: false,
        fields: { ears: 0, neck: 0, breasts: 0, nipples: 0, clit: 0, pussy: 0, cock: 0, glans: 0, balls: 0, prostate: 0, ass: 0, anus: 0, urethra: 0, hands: 0, feet: 0, tail: 0 },
        protocol: 'npc_<名>.taming.* 调教等级(0-10)：【通用】ears 耳朵 / neck 脖子 / nipples 乳头 / ass 臀 / anus 菊花 / hands 手 / feet 脚 / tail 尾巴（兽类）；【女性】breasts 乳房 / clit 阴蒂 / pussy 小穴 / urethra 尿道；【男性】cock 阴茎 / glans 龟头 / balls 睾丸 / prostate 前列腺；随剧情调教互动增减；⚠️ 按 gender 写对应性别部位：男性禁止写女性部位，女性禁止写男性部位；人类/无兽耳种族没有 ears 和 tail（只有兽娘/猫娘/狐娘等有尾巴种族才有）',
        schema: { 'npc_*.taming.*': { type: 'int', min: 0, max: 10 } },
        groups: { '通用': ['ears', 'neck', 'nipples', 'hands', 'feet', 'ass', 'anus', 'tail'], '女性': ['breasts', 'clit', 'pussy', 'urethra'], '男性': ['cock', 'glans', 'balls', 'prostate'] },
    },
    appearance: {
        name: '外貌身材', icon: '💃', on: true,
        fields: {
            hair: '', height: '', weight: '', build: '', skin: '', face: '', eyes: '', brows: '', nose: '', lips: '', teeth: '', aura: '', scent: '',
            bust: '', chest: '', waist: '', hips: '', legs: '', feet: '', shoulders: '', collarbone: '',
            nipples: '', areola: '', pubic: '', pussy: '', labia: '', clit: '', bodyhair: '', sensitive: '',
        },
        protocol: 'npc_<名>.appearance 外貌身材（文本字段，新角色登场按人设完整填写，随剧情变化 set 更新）：【外貌】hair 发型发色(白色及腰长发)/height 身高(165cm)/weight 体重(48kg)/build 体型体态(纤细匀称)/skin 肤色(白皙)/face 脸型(鹅蛋脸)/eyes 眼睛(桃花眼)/brows 眉毛(柳叶眉)/nose 鼻子(小巧挺鼻)/lips 嘴唇(樱桃小嘴)/teeth 牙齿(贝齿)/aura 气质(清冷)/scent 体香(淡淡奶香)；【身材】bust 胸部(36D)/chest 胸围/waist 腰(蜂腰)/hips 臀(蜜桃臀)/legs 腿(细长美腿)/feet 脚(玉足)/shoulders 肩(直角肩)/collarbone 锁骨(性感锁骨)；【私密】nipples 乳头(内陷乳头)/areola 乳晕(淡粉乳晕)/pubic 阴毛(白虎=无阴毛)/pussy 小穴(粉嫩小穴)/labia 阴唇(粉嫩薄唇)/clit 阴蒂(小巧敏感)/bodyhair 体毛(光滑无毛)/sensitive 敏感带(耳垂腰侧)',
    },
    outfit: {
        name: '服装', icon: '👗', on: false, type: 'outfit',
        fields: {},  // 动态：衣物名由 LLM 按角色实际穿着 set（outfit.青衫 / outfit.卫衣 / outfit.内衣 / outfit.内裤…）
        protocol: 'npc_<名>.outfit.<衣物名> 服装状态：衣物名按角色实际穿着动态设定（如 outfit.青衫、outfit.卫衣、outfit.内衣、outfit.内裤、outfit.长裙、outfit.拖鞋），值 on / 半脱 / off；新角色登场时按其穿着初始化，随剧情脱穿更新',
    },
    equipment: {
        name: '装备', icon: '⚔️', on: false,
        fields: { weapon: '无', armor: '无' },
        protocol: 'npc_<名>.equipment：weapon 武器 / armor 防具',
    },
    physiology: {
        name: '生理健康', icon: '❤️‍🩹', on: false,
        fields: { satiety: 100, tired: 0, health: 100 },
        protocol: 'npc_<名>.physiology：satiety 饱食(0-100) / tired 疲劳(0-100) / health 健康(0-100)',
        schema: { 'npc_*.physiology.*': { type: 'int', min: 0, max: 100 } },
    },
    effects: {
        name: '状态效果', icon: '💊', on: false, type: 'effects',
        fields: {}, protocol: 'npc_<名>.effects 状态标记：add 用 {"add":{"npc_<名>.effects.发情":1}}，del 移除',
    },
    bondage: {
        name: '束缚道具', icon: '⛓️', on: false,
        fields: { collar: 'off', gag: 'off', cuffs: 'off', chastity: 'off' },
        protocol: 'npc_<名>.bondage.* 束缚道具（值 on/off）：【项圈】collar / 【口球】gag / 【手铐】cuffs / 【贞操锁】chastity',
        groups: { '项圈': ['collar'], '口球': ['gag'], '手铐': ['cuffs'], '贞操锁': ['chastity'] },
    },
    fluids: {
        name: '体液', icon: '💧', on: false,
        fields: { inside: 0, outside: 0, wetness: 0 },
        protocol: 'npc_<名>.fluids：【体内】inside / 【体外】outside / 【湿润度】wetness(0-10)',
        schema: { 'npc_*.fluids.wetness': { type: 'int', min: 0, max: 10 }, 'npc_*.fluids.inside': { type: 'int', min: 0 } },
        groups: { '体内': ['inside'], '体外': ['outside'], '湿润度': ['wetness'] },
    },
    sex_exp: {
        name: '性经验', icon: '🔥', on: false,
        fields: { virgin: true, experience: 0 },
        protocol: 'npc_<名>.sex：virgin 处子(布尔) / experience 经验值(0-100)',
        schema: { 'npc_*.sex.experience': { type: 'int', min: 0, max: 100 } },
    },
    pregnancy: {
        name: '孕期', icon: '🤰', on: false,
        fields: { state: '无', weeks: 0 },
        protocol: 'npc_<名>.pregnancy：state 状态(无/怀孕) / weeks 孕期周数',
        schema: { 'npc_*.pregnancy.weeks': { type: 'int', min: 0 } },
    },
    npc_inventory: {
        name: '角色背包', icon: '👜', on: false, type: 'npc_inventory',
        protocol: 'npc_<名>.inventory.<物品> 角色私人物品（数字计数）',
    },
    secrets: {
        name: '秘密伏笔', icon: '🤫', on: false, type: 'secrets',
        fields: {}, protocol: 'npc_<名>.secrets 秘密数组：add 用 {"add":{"npc_<名>.secrets.秘密名":1}}，永不主动向玩家透露',
    },
    bloodline: {
        name: '血脉体质', icon: '🐉', on: false,
        fields: { bloodline: '普通', constitution: '普通' },
        protocol: 'npc_<名>.blood：bloodline 血脉 / constitution 体质',
    },
    story_progress: {
        name: '剧情进度', icon: '📜', on: false,
        fields: { chapter: '序章' },
        protocol: 'story：chapter 章节 / 关键事件用 add {"add":{"story.events.<事件>":1}}',
    },
    history: { name: '状态历史', icon: '📊', on: false, type: 'history', protocol: '' },
};

// 默认开启的核心模块
const CORE_MODULES = ['world', 'player', 'player_status', 'inventory', 'npc_core', 'npc_list', 'quick_actions'];

// 模块分组（小白化：设置里按组显示）
const MODULE_GROUPS = {
    memory: 'npc',   // 🧠 记忆模块（v4.5 参与排序，归角色组）
    world: 'core', player: 'core', player_status: 'player', inventory: 'core',
    npc_core: 'core', npc_list: 'core', quick_actions: 'core',
    world_events: 'world', factions: 'world', story_progress: 'world',
    growth: 'player', reputation: 'player', currency: 'player',
    multi_affection: 'npc', outfit: 'npc', equipment: 'npc', physiology: 'npc', npc_inventory: 'npc',
    taming: 'nsfw', appearance: 'nsfw', effects: 'nsfw', bondage: 'nsfw', fluids: 'nsfw', sex_exp: 'nsfw', pregnancy: 'nsfw',
    secrets: 'advanced', bloodline: 'advanced', history: 'advanced',
};
const GROUP_NAMES = { core: '⭐ 核心（开箱即用）', world: '🌍 世界信息', player: '🧙 玩家', npc: '👥 角色', nsfw: '🔞 亲密扩展', advanced: '🔬 高级' };

// 模块说明（悬停提示）
const MODULE_DESCS = {
    world: '时间/地点/天气/季节/天数', player: '名字/性别/气血/钱（按世界类型变）', player_status: '体力/精力/饱食/疲劳',
    inventory: '玩家背包（物品+数量）', npc_core: '角色的名字/种族/好感/心情/关系', npc_list: '所有出场角色列表',
    quick_actions: '面板快捷操作', world_events: '世界大事记（秘境/灾害/事件）', factions: '宗门/家族等势力好感',
    story_progress: '主线章节/剧情阶段', growth: '等级/经验/技能', reputation: '名望/善恶值',
    currency: '多种货币（灵石/金币/贡献点）', multi_affection: '亲情/友情/爱情/性欲 四维好感',
    taming: '调教等级（耳朵/乳房/小穴等部位0-10）', outfit: '角色的穿着（衣服/内衣/丝袜/饰品）',
    appearance: '外貌/身材/私密（发型发色/罩杯/玉足/小穴等文本描述）',
    equipment: '武器/防具', physiology: '饱食/疲劳/健康', effects: '状态效果（受伤/中毒/发情等）',
    bondage: '束缚道具（项圈/口球/手铐）', fluids: '体液状态（体内/体外/湿润度）',
    sex_exp: '性经验（处子/经验值）', pregnancy: '孕期状态', npc_inventory: '角色自己的物品',
    secrets: '秘密伏笔（面板隐藏，仅剧情驱动）', bloodline: '血脉/体质', history: '状态变化历史',
};

// 面板显示模式
const PANEL_MODES = {
    card: '单卡片',
    sidebar: '右侧边栏',
};

// 一键配置
const QUICK_CONFIGS = {
    daily: { name: '日常', desc: '基础世界+角色好感', mods: ['world', 'player', 'player_status', 'inventory', 'npc_core', 'npc_list', 'quick_actions'] },
    nsfw: { name: '亲密', desc: '日常+外貌/调教/服装/性经验等', mods: ['world', 'player', 'player_status', 'inventory', 'npc_core', 'npc_list', 'quick_actions', 'multi_affection', 'appearance', 'taming', 'outfit', 'effects', 'bondage', 'fluids', 'sex_exp', 'npc_inventory'] },
    full: { name: '全开', desc: '所有模块全开', mods: Object.keys(MODULES) },
};

// ============================================================
// 运行时状态
// ============================================================
let settings = loadSettings();
let worldState = null;
let preGenState = null;   // 生成前状态快照（swipe/regenerate 回退用）
// v4.5：消息级状态快照（每条 AI 消息关联"生成前状态"，regenerate/swipe 精准回退）
const msgSnapshots = new Map();   // mes.id → 生成前状态深拷贝
let lastAiMesId = null;           // 最近一条 AI 消息 id（MESSAGE_DELETED 比对用）
// 2026-08-14：回退快照 v2（用户拍板「整份快照」）——key 用 chat 数组 index（mesId），
// 内容 = 状态 + 记忆 + 总结隐藏楼层 + chatMetadata 摘要，三系统一起回退
const snapshots = new Map();      // mesId → { state, memory, hidden, metaSummary }
const SNAPSHOT_MAX = 20;          // 快照上限（防聊天长内存膨胀）
// v4.5：状态更新记录（设置面板 📜 查证用，不靠悬浮球一晃而过）
let updateLog = [];               // [{ts, who, action, detail}]
const UPDATE_LOG_KEY = '_ws_update_log';
const UPDATE_LOG_MAX = 60;
let schema = {};
let uiConfig = {};
let lastChanges = [];
let lastCheckResult = null;   // v7.5.22 D20检定结果（解析端掷骰产出，下一轮注入【CHECK RESULT】）
let __wsLastCheckTs = 0;      // v7.5.22 检定结果播报防重（同一条结果只播一次）
let panelVisible = false;
let settingsOpen = false;
let settingsTab = 'appearance';   // 设置页签：appearance | modules | storage | memory
let foldState = { order: false, toggles: false, fields: false };   // 模块Tab折叠区：顺序/开关/字段（默认全折叠，节省空间）
let expandedChars = {};   // 角色展开状态
let expandedSections = {}; // 模块区块展开状态
// v7.4：记忆模块（<details>）展开状态持久化——window 上共享给 memory-engine 读取
window.__wsExpandedMem = window.__wsExpandedMem || {};

function loadSettings() {
    try {
        const saved = JSON.parse(localStorage.getItem(LS_SETTINGS));
        const merged = {
            ...structuredClone(DEFAULT_SETTINGS),
            ...(saved || {}),
            modules: { ...DEFAULT_SETTINGS.modules, ...(saved?.modules || {}) },
            appearance: { ...(DEFAULT_SETTINGS.appearance || {}), ...(saved?.appearance || {}) },
            customFields: saved?.customFields || [],
            fieldOverrides: saved?.fieldOverrides || {},
            fieldGroups: { ...(DEFAULT_SETTINGS.fieldGroups || {}), ...(saved?.fieldGroups || {}) },
            customModules: saved?.customModules || [],
            moduleOrder: saved?.moduleOrder || null,
        };
        // localStorage 里没有设置 → 异步从 IndexedDB 读设置（标记写不进也查，双保险）
        if (!saved) {
            IMG_DB.getState('settings').then(st => {
                if (st && typeof st === 'object') {
                    settings = { ...merged, ...st, modules: { ...merged.modules, ...(st.modules || {}) }, appearance: { ...(merged.appearance || {}), ...(st.appearance || {}) }, fieldGroups: { ...(merged.fieldGroups || {}), ...(st.fieldGroups || {}) } };
                    renderPanel();
                }
            });
        }
        return merged;
    } catch {
        return structuredClone(DEFAULT_SETTINGS);
    }
}

function saveSettings() {
    try {
        localStorage.setItem(LS_SETTINGS, JSON.stringify(settings));
    } catch (e) {
        // 超限：先全库清理图片；仍不行就把设置整个存 IndexedDB（localStorage 留标记）
        console.warn('[WorldState] 设置存储超限，正在全库清理图片:', e.message);
        __needResave = true;
        migrateAllLegacyStorage().then(async () => {
            if (__needResave) {
                __needResave = false;
                try { localStorage.setItem(LS_SETTINGS, JSON.stringify(settings)); }
                catch (e2) {
                    // localStorage 被 ST 自身数据占满 → 设置存 IndexedDB
                    console.warn('[WorldState] 设置存入 IndexedDB（localStorage 已满）');
                    const ok = await IMG_DB.putState('settings', settings);
                    if (ok) {
                        try { localStorage.setItem(LS_SETTINGS + '_idb', '1'); } catch (e3) { /* 标记写不进也没关系，读时先查 IDB */ }
                    }
                }
            }
        });
    }
}


let __migrating = false;       // 防重入锁（并发 saveState 超限不重复跑）
let __migratedOnce = false;    // 本会话已跑过迁移（避免反复失败死循环）
let __needResave = false;      // 迁移期间有保存请求 → finally 统一重存

/** 全库清理：遍历 localStorage 所有 statspanel_state_* key，把历史遗留的 base64/IndexedDB key 全部搬上服务器 */
async function migrateAllLegacyStorage() {
    if (__migrating) return false;
    __migrating = true;
    try {
        let moved = 0;
        const moveToServer = async (dataUrl, kind, npcKey) => {
            if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image')) return null;
            const url = await uploadImgToServer(dataUrl, imgFileName(kind, npcKey));
            if (url) moved++;
            return url;
        };
        /** 递归扫描对象，把 base64 和 IndexedDB key 换成服务器 URL；返回是否改动 */
        const scanObj = async (obj, path) => {
            let changed = false;
            for (const [kk, vv] of Object.entries(obj)) {
                if (typeof vv === 'string') {
                    if (vv.startsWith('/user/files/') || vv.startsWith('/files/')) continue;
                    let dataUrl = vv;
                    if (isImgKey(vv)) {
                        const img = await IMG_DB.get(vv);
                        if (!img) { delete obj[kk]; changed = true; continue; }
                        dataUrl = img;
                    }
                    if (dataUrl.startsWith('data:image')) {
                        const url = await moveToServer(dataUrl, 'm', path + '.' + kk);
                        if (url) { obj[kk] = url; changed = true; }
                    }
                } else if (vv && typeof vv === 'object' && !Array.isArray(vv)) {
                    if (await scanObj(vv, path + '.' + kk)) changed = true;
                }
            }
            return changed;
        };
        // 1) 当前 settings（内存）
        if (settings) await scanObj(settings, 'settings');   // 整个 settings（customFields 等也可能藏 base64）
        // 2) 当前 worldState（内存）
        if (worldState) await scanObj(worldState, 'ws');
        // 3) 所有历史 statspanel_state_* key（重点！旧聊天的大 base64 全在这里占空间）
        const keys = [];
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k && k.startsWith(LS_PREFIX)) keys.push(k);
        }
        for (const k of keys) {
            try {
                const raw = localStorage.getItem(k);
                if (!raw || raw.length < 10000) continue;   // 小 key 不管
                const st = JSON.parse(raw);
                if (!st || typeof st !== 'object') continue;
                if (await scanObj(st, k)) {
                    try { localStorage.setItem(k, JSON.stringify(st)); } catch (e) { /* 单 key 仍大就留着 */ }
                }
            } catch (e) { /* 坏 key 跳过 */ }
        }
        if (moved > 0) {
            console.warn(`[WorldState] 全库清理完成：共迁移 ${moved} 张旧图片到服务器文件目录`);
            try { saveSettings(); } catch (e) { /* 忽略 */ }
        }
        return moved > 0;
    } catch (e) {
        console.warn('[WorldState] 全库清理失败:', e.message);
        return false;
    } finally {
        __migrating = false;
        // 统一重存：迁移期间任何超限的保存请求，解锁后重试一次
        if (__needResave) {
            __needResave = false;
            saveSettings();
            trySaveStateDirect();
        }
    }
}

/** 直接保存状态（不触发迁移，防止递归），成功返回 true */
function trySaveStateDirect() {
    const chatId = getCurrentChatId();
    if (!chatId || !worldState) return false;
    try {
        localStorage.setItem(LS_PREFIX + chatId, JSON.stringify(worldState));
        return true;
    } catch (e) {
        console.warn('[WorldState] 存储仍超限（已迁移过图片）。数据不会丢失，请检查状态里是否有超大字段。');
        diagnoseStorage();
        return false;
    }
}

/** 诊断：打印 localStorage 各 key 大小 + worldState 最大字段（定位超限真凶） */
function diagnoseStorage() {
    try {
        console.warn('[WorldState] —— 存储诊断 ——');
        let total = 0;
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            const v = localStorage.getItem(k) || '';
            const kb = (v.length / 1024).toFixed(1);
            total += v.length;
            if (v.length > 20000) console.warn(`  key[${k}] = ${kb}KB`);
        }
        console.warn(`  总计 ~${(total / 1024 / 1024).toFixed(2)}MB / 5MB`);
        if (worldState) {
            const big = [];
            const walk = (obj, path, depth) => {
                if (depth > 4 || !obj || typeof obj !== 'object') return;
                for (const [k, v] of Object.entries(obj)) {
                    const p = path + '.' + k;
                    if (typeof v === 'string' && v.length > 5000) big.push([p, v.length]);
                    else if (v && typeof v === 'object') walk(v, p, depth + 1);
                }
            };
            walk(worldState, 'ws', 0);
            big.sort((a, b) => b[1] - a[1]);
            for (const [p, len] of big.slice(0, 8)) console.warn(`  worldState${p} = ${(len / 1024).toFixed(1)}KB`);
        }
    } catch (e) { /* 忽略 */ }
}

// ============================================================
// 角色卡配置
// ============================================================
function getCharConfig() {
    const ch = characters?.[this_chid];
    return ch?.data?.extensions?.[MODULE] || {};
}

function resolveWorldType() {
    const cfg = getCharConfig();
    const wt = cfg.worldType || cfg.template || settings.worldType;
    if (wt && wt !== 'auto' && WORLD_TYPES[wt]) return wt;
    // 自动检测：从描述/人格关键词
    const ch = characters?.[this_chid];
    const text = [ch?.description, ch?.personality, ch?.scenario, ch?.name].join(' ').toLowerCase();
    // 关键词加权：场景词(3) > 物件词(2) > 职业词(1)，取总分最高
    const kw = [
        ['xianxia', [['修仙', 3], ['灵气', 2], ['境界', 2], ['修士', 2], ['丹药', 2], ['宗门', 2], ['仙', 1]]],
        ['wuxia', [['武侠', 3], ['内力', 2], ['江湖', 2], ['武林', 2], ['侠', 1]]],
        ['scifi', [['星际', 3], ['飞船', 2], ['银河', 2], ['机甲', 2], ['太空', 2], ['赛博', 2]]],
        ['apocalypse', [['末世', 3], ['丧尸', 2], ['废土', 2], ['末日', 2], ['幸存者', 1]]],
        ['fantasy', [['魔法', 3], ['勇者', 2], ['魔王', 2], ['精灵', 2], ['龙族', 2], ['奇幻', 2]]],
        ['palace', [['宫廷', 3], ['后宫', 2], ['宫斗', 2], ['妃', 1]]],
        ['urban', [['都市', 3], ['公寓', 2], ['公司', 2], ['城市', 2], ['现代', 2]]],
        ['academy', [['学园', 3], ['校园', 3], ['学院', 3], ['学生', 1], ['老师', 1]]],
    ];
    let best = null, bestScore = 0;
    for (const [type, pairs] of kw) {
        let score = 0;
        for (const [w, s] of pairs) if (text.includes(w)) score += s;
        if (score > bestScore) { bestScore = score; best = type; }
    }
    if (best) return best;
    return 'generic';
}

function resolvePlayerGender() {
    const cfg = getCharConfig();
    if (cfg.playerGender) return cfg.playerGender;
    if (settings.playerGender !== 'auto') return settings.playerGender;
    // v7.1.1：auto 只信「显式描述」，不信称呼词——「用户/姐姐」是 NPC 对玩家的叫法，
    // 猫娘叫你「用户」不代表你是男的（实测翻车：测试猫娘卡全是「用户」→ 玩家被推断 male）
    const ch = characters?.[this_chid];
    const text = [ch?.description, ch?.personality, ch?.scenario, ch?.first_mes].filter(Boolean).join(' ').toLowerCase();
    // 显式表述：描述里直接说玩家性别（「你是女生」「玩家是女性」）
    if (/你(是|为)(个|一|位)?(女|男)(生|孩|性|人)|玩家(是|为)(女|男)(性|生)?|你是姐姐|你是妹妹/.test(text)) return /女/.test(text) ? 'female' : 'male';
    if (/(女主|女主角|女玩家|女生视角|女性玩家|你是她)/.test(text)) return 'female';
    if (/(男主|男主角|男玩家|男性玩家)/.test(text)) return 'male';
    return 'auto';   // 推断不出 → 保持 auto，面板显示「未设置」+ 引导
}

// ============================================================
// 状态树：初始 / 加载 / 保存 / 应用
// ============================================================
function buildInitialState() {
    const wt = resolveWorldType();
    const worldType = WORLD_TYPES[wt] || WORLD_TYPES.generic;
    const state = {};

    const mods = enabledModules();
    const cfg = getCharConfig();
    const init = cfg.initial || {};   // 兼容旧版 initial 配置
    if (mods.world) {
        state.world = { ...MODULES.world.fields };
        Object.assign(state.world, cfg.world || init.world || {});
    }
    if (mods.player) {
        state.player = { name: (name1 && name1.trim()) ? name1.trim() : '{{user}}', gender: resolvePlayerGender(), ...(worldType.player || {}) };
        // 女性额外字段
        if (state.player.gender === 'female') {
            state.player.period = '正常';
            state.player.sensitivity = 0;
            state.player.development = 0;
        }
        Object.assign(state.player, cfg.player || init.player || {});
    }
    for (const key of ['player_status', 'growth', 'reputation']) {
        if (mods[key] && MODULES[key].fields) {
            Object.assign(state.player, MODULES[key].fields);
        }
    }
    if (mods.inventory) state.inventory = { ...(cfg.inventory || init.inventory || {}) };
    if (mods.currency) state.currency = {};
    if (mods.factions) state.factions = {};
    if (mods.world_events) state.world_events = {};

    // 不自动创建主角色——角色由 LLM 状态块中首次出现时动态注册（见 ensureNpcEntity）

    if (mods.story_progress) state.story = { ...MODULES.story_progress.fields };
    applyCustomFields(state);   // 自定义字段
    // 自定义模块（player/world 目标）初始化
    for (const cm of getCustomModules()) {
        if (cm.on === false || !cm.fields?.length) continue;
        if (cm.target === 'player') {
            state.player[cm.id] = {};
            for (const f of cm.fields) state.player[cm.id][f.key] = typeof f.init === 'number' ? f.init : (f.type === 'status' ? 'off' : (f.type === 'text' ? '' : 0));
        } else if (cm.target === 'world') {
            state[cm.id] = {};
            for (const f of cm.fields) state[cm.id][f.key] = typeof f.init === 'number' ? f.init : (f.type === 'status' ? 'off' : (f.type === 'text' ? '' : 0));
        }
    }
    state._meta = { worldType: wt };   // 记录世界类型，供变更检测
    return state;
}

/** 主角色名：直接读角色卡 name 字段（不猜、不提取、不黑名单） */
function extractMainCharName() {
    const ch = characters?.[this_chid];
    if (!ch?.name) return null;
    // 已有 npc 实体优先（旧数据兼容，避免重复创建）
    for (const [k, v] of Object.entries(worldState || {})) {
        if (k.startsWith('npc_') && v && typeof v === 'object' && v.name) {
            const vn = String(v.name);
            if (ch.name.includes(vn) && vn.length >= 2) return vn;
        }
    }
    return ch.name;   // 直接用角色卡 name 字段
}

function buildNpcInitial(name, isMain = false) {
    const npc = {};
    const mods = enabledModules();
    if (mods.npc_core) {
        Object.assign(npc, MODULES.npc_core.fields, { name });
        const cfg = getCharConfig();
        if (isMain) {
            const ch = characters?.[this_chid];
            Object.assign(npc, cfg.npc || {});
            if (ch?.data?.description) npc.gender = npc.gender || '女';
        }
    }
    if (mods.multi_affection) {
        const defs = getModuleFieldDefs('multi_affection');
        npc.affections = {};
        for (const f of defs) npc.affections[f.key] = typeof f.init === 'number' ? f.init : 0;
    }
    if (mods.taming) {
        const defs = getModuleFieldDefs('taming');
        npc.taming = {};
        for (const f of defs) npc.taming[f.key] = typeof f.init === 'number' ? f.init : 0;
    }
    if (mods.appearance) {
        const defs = getModuleFieldDefs('appearance');
        npc.appearance = {};
        for (const f of defs) npc.appearance[f.key] = f.init ?? '';
    }
    if (mods.outfit) npc.outfit = {};  // 动态：由 LLM 按角色穿着初始化
    if (mods.equipment) {
        const defs = getModuleFieldDefs('equipment');
        npc.equipment = {};
        for (const f of defs) npc.equipment[f.key] = f.init ?? '';
    }
    if (mods.physiology) {
        const defs = getModuleFieldDefs('physiology');
        npc.physiology = {};
        for (const f of defs) npc.physiology[f.key] = typeof f.init === 'number' ? f.init : 0;
    }
    if (mods.effects) npc.effects = {};
    if (mods.bondage) {
        const defs = getModuleFieldDefs('bondage');
        npc.bondage = {};
        for (const f of defs) npc.bondage[f.key] = f.init ?? 'off';
    }
    if (mods.fluids) {
        const defs = getModuleFieldDefs('fluids');
        npc.fluids = {};
        for (const f of defs) npc.fluids[f.key] = typeof f.init === 'number' ? f.init : 0;
    }
    if (mods.sex_exp) {
        const defs = getModuleFieldDefs('sex_exp');
        npc.sex = {};
        for (const f of defs) npc.sex[f.key] = f.init ?? false;
    }
    if (mods.pregnancy) {
        const defs = getModuleFieldDefs('pregnancy');
        npc.pregnancy = {};
        for (const f of defs) npc.pregnancy[f.key] = f.init ?? '';
    }
    if (mods.npc_inventory) npc.inventory = {};
    if (mods.secrets) npc.secrets = {};
    if (mods.bloodline) {
        const defs = getModuleFieldDefs('bloodline');
        npc.blood = {};
        for (const f of defs) npc.blood[f.key] = f.init ?? '';
    }
    // 自定义模块（npc 目标）
    for (const cm of getCustomModules()) {
        if (cm.target === 'npc' && cm.on !== false && cm.fields?.length) {
            npc[cm.id] = {};
            for (const f of cm.fields) npc[cm.id][f.key] = typeof f.init === 'number' ? f.init : (f.type === 'status' ? 'off' : (f.type === 'text' ? '' : 0));
        }
    }
    return npc;
}

function enabledModules() {
    const m = Object.fromEntries(Object.keys(MODULES).map(k => [k, settings.modules[k] !== false]));
    // v7.5.9：自定义模块也进 enabledModules（语义完整，防未来调用遗漏）
    for (const cm of settings.customModules || []) m[cm.id] = cm.on !== false;
    return m;
}

function loadState() {
    const chatId = getCurrentChatId();
    let saved = null;
    if (chatId) {
        try {
            const raw = localStorage.getItem(LS_PREFIX + chatId);
            if (raw === '__IDB__' || !raw) {
                // 状态在 IndexedDB（超大状态兜底）——异步读，先标记等待。
                // !raw 也查：localStorage 满时 '__IDB__' 标记可能写不进 → 按 IDB 有无兜底（双保险）
                // v7.5.19（F-会话级存档）竞态修复：IDB 读取异步返回，若期间切了聊天，
                // 旧聊天的状态回包会覆盖新聊天 worldState（多场景快速切换 = 串档点）。
                // 回包时校验当前 chatId 仍是请求时的聊天，不是则丢弃过期结果。
                const reqChatId = chatId;
                IMG_DB.getState(chatId).then(st => {
                    if (st && typeof st === 'object' && getCurrentChatId() === reqChatId) {
                        worldState = st;
                        ensureNpcDefaults();
                        renderPanel();
                    }
                });
            } else if (raw) {
                saved = JSON.parse(raw);
            }
        } catch { saved = null; }
    }
    const cfg = getCharConfig();
    schema = buildSchema();
    uiConfig = cfg.ui || {};
    worldState = saved && typeof saved === 'object' && Object.keys(saved).length
        ? saved
        : buildInitialState();
    // 清理历史遗留的超大图片（>150KB 的 base64，旧版没压缩留下的，占满存储）
    for (const [k, v] of Object.entries(worldState)) {
        if (k.startsWith('npc_') && v && typeof v === 'object') {
            for (const [kk, vv] of Object.entries(v)) {
                if (typeof vv === 'string' && vv.startsWith('data:image') && vv.length > 150000) {
                    if (kk === '_cardBg') v._cardBg = null;
                    else delete v[kk];
                }
            }
        }
    }
    // 世界类型变更检测：设置改了世界类型 → 重建世界/玩家/背包，保留 NPC 实体
    const wtNow = resolveWorldType();
    if (saved && saved._meta && saved._meta.worldType && saved._meta.worldType !== wtNow) {
        const fresh = buildInitialState();
        for (const [k, v] of Object.entries(worldState)) {
            if (k.startsWith('npc_')) fresh[k] = v;
        }
        worldState = fresh;
    }
    ensureNpcDefaults();
    // 字段定义变更后补的新字段持久化（避免每次加载都重复补齐）；不触发迁移（init 会跑全库清理）
    trySaveStateDirect();
    // 清理误建的"角色卡全名"实体（修复：角色卡名字被当成角色）
    const ch = characters?.[this_chid];
    if (ch?.name) {
        const mainName = extractMainCharName();
        for (const [k, v] of Object.entries(worldState)) {
            if (k.startsWith('npc_') && v && typeof v === 'object' && v.name === ch.name) {
                if (!mainName || k !== 'npc_' + mainName) {
                    delete worldState[k];
                }
            }
        }
    }
    // v4.10.1：清理玩家名误建实体（npc_玩家名 这种——LLM 偶尔把玩家当初始化对象）
    for (const k of Object.keys(worldState)) {
        if (isPlayerNpcPath(k)) {
            console.warn('[WorldState] 🧹 清理玩家名NPC实体:', k);
            delete worldState[k];
        }
    }
    lastChanges = [];
}

function buildSchema() {
    const s = {};
    const mods = enabledModules();
    for (const [key, mod] of Object.entries(MODULES)) {
        if (mods[key] && mod.schema) Object.assign(s, mod.schema);
    }
    // 模块字段覆盖：按用户定义的 min/max 生成 schema（多维好感等）
    for (const [mk, defs] of Object.entries(settings.fieldOverrides || {})) {
        if (!Array.isArray(defs)) continue;
        const base = mk === 'multi_affection' ? 'affections' : (mk === 'sex_exp' ? 'sex' : mk);
        for (const f of defs) {
            if (f.type === 'bar' || f.type === 'num') {
                s['npc_*.' + base + '.' + f.key] = { type: 'int', min: typeof f.min === 'number' ? f.min : 0, max: typeof f.max === 'number' ? f.max : 100 };
            }
        }
    }
    // 自定义模块：npc 目标按字段生成 schema
    for (const cm of settings.customModules || []) {
        if (cm.target !== 'npc') continue;
        for (const f of cm.fields || []) {
            if (f.type === 'bar' || f.type === 'num') {
                s['npc_*.' + cm.id + '.' + f.key] = { type: 'int', min: typeof f.min === 'number' ? f.min : 0, max: typeof f.max === 'number' ? f.max : 100 };
            }
        }
    }
    const cfg = getCharConfig();
    if (cfg.schema) Object.assign(s, cfg.schema);
    return s;
}

/** 按字段定义补齐对象：缺的字段补默认值，已有的保留（不覆盖不删除） */
function ensureModuleFields(obj, defs) {
    if (!obj || typeof obj !== 'object') return {};
    for (const f of defs) {
        if (!(f.key in obj)) {
            obj[f.key] = typeof f.init === 'number' ? f.init : (f.type === 'status' ? 'off' : (f.type === 'text' ? '' : 0));
        }
    }
    return obj;
}

/** 确保所有 npc 实体都有开启模块的默认字段（兼容随机NPC + 字段定义变更后补新字段不丢旧值） */
function ensureNpcDefaults() {
    if (!worldState) return;
    const mods = enabledModules();
    for (const [key, npc] of Object.entries(worldState)) {
        if (!key.startsWith('npc_') || !npc || typeof npc !== 'object') continue;
        const name = npc.name || key.replace('npc_', '');
        if (mods.npc_core && typeof npc.name === 'undefined') npc.name = name;
        if (mods.multi_affection) npc.affections = ensureModuleFields(npc.affections || {}, getModuleFieldDefs('multi_affection'));
        if (mods.taming) npc.taming = ensureModuleFields(npc.taming || {}, getModuleFieldDefs('taming'));
        if (mods.appearance) npc.appearance = ensureModuleFields(npc.appearance || {}, getModuleFieldDefs('appearance'));
        if (mods.outfit && !npc.outfit) npc.outfit = {};
        if (mods.equipment) npc.equipment = ensureModuleFields(npc.equipment || {}, getModuleFieldDefs('equipment'));
        if (mods.physiology) npc.physiology = ensureModuleFields(npc.physiology || {}, getModuleFieldDefs('physiology'));
        if (mods.effects && !npc.effects) npc.effects = {};
        if (mods.bondage) npc.bondage = ensureModuleFields(npc.bondage || {}, getModuleFieldDefs('bondage'));
        if (mods.fluids) npc.fluids = ensureModuleFields(npc.fluids || {}, getModuleFieldDefs('fluids'));
        if (mods.sex_exp) npc.sex = ensureModuleFields(npc.sex || {}, getModuleFieldDefs('sex_exp'));
        if (mods.pregnancy) npc.pregnancy = ensureModuleFields(npc.pregnancy || {}, getModuleFieldDefs('pregnancy'));
        if (mods.npc_inventory && !npc.inventory) npc.inventory = {};
        if (mods.secrets && !npc.secrets) npc.secrets = {};
        if (mods.bloodline) npc.blood = ensureModuleFields(npc.blood || {}, getModuleFieldDefs('bloodline'));
        // 自定义模块（npc 目标）补默认
        for (const cm of getCustomModules()) {
            if (cm.target === 'npc' && cm.on !== false && cm.fields?.length) {
                npc[cm.id] = ensureModuleFields(npc[cm.id] || {}, cm.fields);
            }
        }
    }
}

function saveState() {
    const chatId = getCurrentChatId();
    if (!chatId || !worldState) return;
    try {
        localStorage.setItem(LS_PREFIX + chatId, JSON.stringify(worldState));
    } catch (e) {
        // 超限：先全库清理图片（搬服务器），仍不行就把整个状态存 IndexedDB（500MB+）
        console.warn('[WorldState] 存储超限，正在全库清理图片...', e.message);
        migrateAllLegacyStorage().then(async moved => {
            if (moved) {
                trySaveStateDirect();   // 清理搬走了图 → 重存
            } else {
                // 图片搬完还超限 → 状态本体太大（LLM 写了大文本等）→ 整个状态进 IndexedDB
                console.warn('[WorldState] 状态超限，改用 IndexedDB 存储（容量 500MB+，无 5MB 限制）');
                const ok = await IMG_DB.putState(chatId, worldState);
                if (ok) {
                    try { localStorage.setItem(LS_PREFIX + chatId, '__IDB__'); } catch (e2) { /* 标记写不进就算了，读时先查 IDB */ }
                    console.warn('[WorldState] 状态已存入 IndexedDB ✅');
                }
            }
        });
    }
}

function resolvePath(obj, path) {
    const parts = path.split('.');
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) {
        const p = parts[i];
        if (!cur[p] || typeof cur[p] !== 'object') cur[p] = {};
        cur = cur[p];
    }
    return { obj: cur, key: parts[parts.length - 1] };
}

// ============================================================
// v7.5.21 A-JSONPatch 兼容层（RFC6902，学自道渊/MVU 生态）
// 状态块支持 JSONPatch 数组格式 [{"op":"replace","path":"/world/time","value":"傍晚"}]
// 旧格式 {set/inc/add/del} 保留兼容；diff.patch 与 set/inc/add/del 可并存同消息。
// 收益：MVU 生态角色卡/预设输出的 JSONPatch 状态块可直接由 statspanel 解析。
// ============================================================
const JSONPATCH_OPS = ['add', 'remove', 'replace', 'move', 'copy', 'test', 'inc'];

/** RFC6902 JSON Pointer → 点号路径（~1→/ ~0→~ 解码；根 "/" 或非法返回 null） */
function jsonPointerToDot(ptr) {
    if (ptr === '/' || ptr === '') return null;
    const s = String(ptr);
    if (!s.startsWith('/')) return null;
    return s.slice(1).split('/').map(seg => seg.replace(/~1/g, '/').replace(/~0/g, '~')).join('.');
}

/** 解析 patch 目标：数组（含 - 尾部）返回 {arr,index}；对象返回 {obj,key}；create=false 且中间层缺失返回 null */
function resolvePatchTarget(path, create) {
    const parts = String(path).split('.');
    let cur = worldState;
    for (let i = 0; i < parts.length - 1; i++) {
        const p = parts[i];
        if (cur[p] === undefined || cur[p] === null) {
            if (!create) return null;
            cur[p] = {};
        }
        cur = cur[p];
        if (typeof cur !== 'object') {
            if (!create) return null;
            cur = cur[p] = {};
        }
    }
    const key = parts[parts.length - 1];
    if (Array.isArray(cur)) {
        if (key === '-') return { arr: cur, index: cur.length };
        const idx = Number(key);
        if (!Number.isInteger(idx)) return null;
        return { arr: cur, index: idx };
    }
    return { obj: cur, key };
}

/** schema 单值校验（A-JSONPatch 用；E-Zod 的 validateSchemaValues(diff) 做 diff 级校验，签名不同避免冲突） */
function patchValueValid(path, value, conf) {
    if (!conf) return true;
    switch (conf.type) {
        case 'int':
        case 'num': {
            if (typeof value !== 'number' || !Number.isFinite(value)) return false;
            if (typeof conf.min === 'number' && value < conf.min) return false;
            if (typeof conf.max === 'number' && value > conf.max) return false;
            return true;
        }
        case 'bool': return typeof value === 'boolean';
        case 'enum': return Array.isArray(conf.enum) && conf.enum.includes(value);
        case 'bar': {
            if (typeof value !== 'number' || !Number.isFinite(value)) return false;
            if (typeof conf.max === 'number' && value > conf.max) return false;
            return true;
        }
        case 'text': return typeof value === 'string';
        default: return true;   // 未知类型放行（老 schema 兼容）
    }
}

/** player.gender=female 自动补女性专属字段（LLM 剧情判定，旧 set 分支与 JSONPatch replace 共用） */
function autoCompletePlayerGender(changes) {
    if (!worldState.player || typeof worldState.player !== 'object') return;
    if (worldState.player.period === undefined) worldState.player.period = '正常';
    if (worldState.player.sensitivity === undefined) worldState.player.sensitivity = 0;
    if (worldState.player.development === undefined) worldState.player.development = 0;
    changes.push({ path: 'player.period', op: 'set', value: '正常' });
}

/** 应用单个 JSONPatch 操作 → changes（数组下标越界钳制尾部；move/copy 深拷贝；test 不拦截）
 *  path 兼容两种格式：RFC6902 指针（/player/hp）或点号路径（player.hp——extractDiff 产物直接喂） */
function applyJsonPatchOp(op) {
    const changes = [];
    if (!op || typeof op !== 'object' || !JSONPATCH_OPS.includes(op.op)) return changes;
    const path = String(op.path || '').startsWith('/')
        ? (jsonPointerToDot(op.path) || '')
        : String(op.path || '');
    if (!path) return changes;   // 根 "/" 或非法指针忽略
    if (isPlayerNpcPath(path)) { console.warn('[WorldState] ⚠️ 拦截玩家名NPC路径:', path); return changes; }
    const t = resolvePatchTarget(path, true);
    if (!t) return changes;

    switch (op.op) {
        case 'replace': {
            ensureNpcEntity(path);
            const v = clampValue(path, op.value);
            if (t.arr) { t.arr[Math.min(t.index, t.arr.length)] = v; }
            else t.obj[t.key] = v;
            changes.push({ path, op: 'set', value: v });
            if (path === 'player.gender' && op.value === 'female') autoCompletePlayerGender(changes);
            break;
        }
        case 'inc': {
            const delta = typeof op.value === 'number' ? op.value : 0;
            if (!delta) break;
            ensureNpcEntity(path);
            if (t.arr) {
                const old = typeof t.arr[t.index] === 'number' ? t.arr[t.index] : 0;
                t.arr[t.index] = clampValue(path, old + delta);
                changes.push({ path, op: 'inc', delta, value: t.arr[t.index] });
            } else {
                const old = typeof t.obj[t.key] === 'number' ? t.obj[t.key] : 0;
                t.obj[t.key] = clampValue(path, old + delta);
                changes.push({ path, op: 'inc', delta, value: t.obj[t.key] });
            }
            break;
        }
        case 'add': {
            if (t.arr) {
                // RFC6902：数组 add = 在下标处插入（越界钳制尾部；- 追加）
                t.arr.splice(Math.min(t.index, t.arr.length), 0, op.value);
                changes.push({ path, op: 'set', value: op.value });
                break;
            }
            // 对象键 add：值是纯对象 且 目标为一级实体名（无点号）→ 实体初始化（npc_ 归一化）
            const isEntityInit = op.value && typeof op.value === 'object' && !Array.isArray(op.value)
                && !String(path).includes('.') && !(path in worldState);
            if (isEntityInit) {
                const npcKey = path.startsWith('npc_') ? path : ('npc_' + path);
                if (!worldState[npcKey]) {
                    const npcName = op.value.name || npcKey.slice(4) || '未知';
                    const base = buildNpcInitial(npcName, false);
                    Object.assign(base, op.value);
                    if (!base.name) base.name = npcName;
                    worldState[npcKey] = base;
                    changes.push({ path: npcKey, op: 'add-entity', value: op.value });
                    break;
                }
            }
            t.obj[t.key] = clampValue(path, op.value);
            changes.push({ path, op: 'set', value: t.obj[t.key] });
            break;
        }
        case 'remove': {
            if (t.arr) {
                if (t.index < t.arr.length) { t.arr.splice(t.index, 1); changes.push({ path, op: 'del' }); }
            } else if (t.key in t.obj) {
                delete t.obj[t.key];
                changes.push({ path, op: 'del' });
            }
            break;
        }
        case 'move': {
            const from = String(op.from || '').startsWith('/')
                ? (jsonPointerToDot(op.from) || '')
                : String(op.from || '');
            if (!from || isPlayerNpcPath(from)) break;
            const src = resolvePatchTarget(from, false);
            if (!src) break;
            const val = src.arr ? src.arr[src.index] : src.obj[src.key];
            if (val === undefined) break;
            if (src.arr) src.arr.splice(src.index, 1); else delete src.obj[src.key];
            const dst = resolvePatchTarget(path, true);
            if (!dst) break;
            if (dst.arr) dst.arr.splice(Math.min(dst.index, dst.arr.length), 0, val);
            else dst.obj[dst.key] = val;
            changes.push({ path, op: 'set', value: val });
            break;
        }
        case 'copy': {
            const from = String(op.from || '').startsWith('/')
                ? (jsonPointerToDot(op.from) || '')
                : String(op.from || '');
            if (!from || isPlayerNpcPath(from)) break;
            const src = resolvePatchTarget(from, false);
            if (!src) break;
            const val = src.arr ? src.arr[src.index] : src.obj[src.key];
            if (val === undefined) break;
            let copy;
            try { copy = JSON.parse(JSON.stringify(val)); } catch (e) { copy = val; }
            const dst = resolvePatchTarget(path, true);
            if (!dst) break;
            if (dst.arr) dst.arr.splice(Math.min(dst.index, dst.arr.length), 0, copy);
            else dst.obj[dst.key] = copy;
            changes.push({ path, op: 'set', value: copy });
            break;
        }
        case 'test': {
            const cur = t.arr ? t.arr[t.index] : t.obj[t.key];
            changes.push({ path, op: 'test', pass: JSON.stringify(cur) === JSON.stringify(op.value) });
            break;
        }
    }
    return changes;
}

/** 判定代码块文本是否为状态块（旧格式 {...} 或 JSONPatch 数组块 [...]）——DOM 隐藏/流式隐藏共用 */
function isStateBlockText(txt) {
    const t = String(txt || '').trim();
    if (!t) return false;
    if (t.startsWith('{')) return /"(set|inc|add|del|memory|summary)"/.test(t) || /^\{\s*\}$/.test(t);
    if (t.startsWith('[')) return /^\s*\[\s*\]\s*$/.test(t) || /\[\s*\{\s*"op"\s*:/.test(t);
    return false;
}

function getSchemaFor(path) {
    for (const [pattern, conf] of Object.entries(schema)) {
        try {
            const re = new RegExp('^' + pattern.replace(/\./g, '\\.').replace(/\*/g, '[^.]+') + '$');
            if (re.test(path)) return conf;
        } catch { /* 忽略坏规则 */ }
    }
    return null;
}

function clampValue(path, value) {
    const conf = getSchemaFor(path);
    if (!conf) return value;
    if (conf.type === 'int') value = Math.round(value);
    if (typeof conf.min === 'number') value = Math.max(conf.min, value);
    if (typeof conf.max === 'number') value = Math.min(conf.max, value);
    return value;
}

/** 预设快捷字段（小白一键添加） */
const PRESET_FIELDS = [
    { name: '称号', path: 'player.title', label: '称号', type: 'text', icon: '👑', desc: '你的称号/名号，如「青云剑仙」' },
    { name: '境界', path: 'player.cultivation', label: '境界', type: 'text', icon: '⛰️', desc: '当前修炼境界' },
    { name: '声望', path: 'player.fame', label: '声望', type: 'num', init: 0, icon: '🌟', desc: '名声/声望数值' },
    { name: '主线进度', path: 'story.chapter', label: '主线进度', type: 'text', icon: '📜', desc: '当前剧情阶段，如「第一章」' },
    { name: '体力', path: 'player.stamina', label: '体力', type: 'bar', init: 100, max: 100, icon: '⚡', desc: '0-100 进度条' },
    { name: '金钱', path: 'player.money', label: '金钱', type: 'num', init: 0, icon: '💰', desc: '额外货币/钱数' },
    { name: '天气', path: 'world.weather', label: '天气', type: 'text', icon: '🌦️', desc: '当前天气' },
    { name: '今日事件', path: 'world.events_today', label: '今日事件', type: 'text', icon: '📯', desc: '今天发生的大事' },
];

/** 位置中文名 → 路径前缀 */
const LOC_PREFIX = { world: 'world.', player: 'player.', other: '' };

/** 从路径推导位置 */
function locOfPath(path) {
    if (String(path).startsWith('world.')) return 'world';
    if (String(path).startsWith('player.')) return 'player';
    return 'other';
}

/** 世界类型 → 字段中文标签（都市不显示"气血"这种修仙词） */
const WORLD_LABELS = {
    xianxia: { hp: '气血', mp: '灵力', gold: '灵石', stamina: '体力', energy: '精力', satiety: '饱食', fatigue: '疲劳' },
    wuxia: { hp: '生命', neili: '内力', silver: '银两', stamina: '体力' },
    urban: { hp: '生命', money: '金钱', stamina: '体力', satiety: '饱食' },
    apocalypse: { hp: '生命', supplies: '物资', threat: '威胁度', satiety: '饱食' },
    fantasy: { hp: '生命', mp: '魔力', gold: '金币', stamina: '体力' },
    scifi: { hp: '生命', energy: '能量', credits: '信用点', stamina: '体力' },
    palace: { hp: '生命', influence: '权势', silver: '银两', stamina: '体力' },
    academy: { hp: '生命', stamina: '体力', money: '零花钱', satiety: '饱食' },
    modern: { hp: '生命', money: '存款', stamina: '体力' },
    generic: { hp: '生命', gold: '金币', stamina: '体力' },
};

/** 字段标签（按当前世界类型） */
function fieldLabel(field) {
    const wt = resolveWorldType();
    const labels = WORLD_LABELS[wt] || WORLD_LABELS.generic;
    return labels[field] || FIELD_LABELS[field] || field;
}

/** 自定义字段列表 */
function getCustomFields() {
    return settings.customFields || [];
}

// ============================================================
// 模块化字段系统 v3：字段定义 / 自定义模块 / 模块顺序
// 字段统一结构：{key, label, desc, min, max, step, type}
//   type: bar(进度条数值) | num(纯数值) | text(文本) | status(状态on/off)
// ============================================================

/** 内置模块的默认字段定义（用户可覆盖：settings.fieldOverrides） */
const BUILTIN_FIELD_DEFS = {
    multi_affection: { fields: { family: 0, friendship: 0, love: 0, lust: 0 }, min: 0, max: 100, step: 1, type: 'bar' },
    taming: { fields: { ears: 0, neck: 0, breasts: 0, nipples: 0, clit: 0, pussy: 0, cock: 0, glans: 0, balls: 0, prostate: 0, ass: 0, anus: 0, urethra: 0, hands: 0, feet: 0, tail: 0 }, min: 0, max: 10, step: 1, type: 'bar' },
    appearance: {
        fields: {
            hair: '', height: '', weight: '', build: '', skin: '', face: '', eyes: '', brows: '', nose: '', lips: '', teeth: '', aura: '', scent: '',
            bust: '', chest: '', waist: '', hips: '', legs: '', feet: '', shoulders: '', collarbone: '',
            nipples: '', areola: '', pubic: '', pussy: '', labia: '', clit: '', bodyhair: '', sensitive: '',
        }, type: 'text',
        groups: {
            '外貌': ['hair', 'height', 'weight', 'build', 'skin', 'face', 'eyes', 'brows', 'nose', 'lips', 'teeth', 'aura', 'scent'],
            '身材': ['bust', 'chest', 'waist', 'hips', 'legs', 'feet', 'shoulders', 'collarbone'],
            '私密': ['nipples', 'areola', 'pubic', 'pussy', 'labia', 'clit', 'bodyhair', 'sensitive'],
        },
    },
    physiology: { fields: { satiety: 100, tired: 0, health: 100 }, min: 0, max: 100, step: 1, type: 'bar' },
    fluids: { fields: { inside: 0, outside: 0, wetness: 0 }, min: 0, max: 10, step: 1, type: 'bar' },
    sex_exp: { fields: { virgin: true, experience: 0 }, min: 0, max: 100, step: 1, type: 'bar', special: ['virgin'] },
    equipment: { fields: { weapon: '无', armor: '无' }, type: 'text' },
    bondage: { fields: { collar: 'off', gag: 'off', cuffs: 'off', chastity: 'off' }, type: 'status' },
    pregnancy: { fields: { state: '无', weeks: 0 }, type: 'text', nums: ['weeks'] },
    bloodline: { fields: { bloodline: '普通', constitution: '普通' }, type: 'text' },
};

/** 默认模块渲染顺序（用户可拖拽排序：settings.moduleOrder）
 *  v7.5.6：重排——core 组（世界/玩家/角色核心）优先，world 扩展、player 扩展次之，NSFW/高级最后。
 *  原顺序 npc 系全部在前导致「玩家组在最下面」（用户出厂重置后暴露） */
const DEFAULT_MODULE_ORDER = [
    'world', 'player', 'player_status', 'inventory', 'npc_core', 'npc_list', 'quick_actions',
    'world_events', 'factions', 'story_progress', 'currency',
    'growth', 'reputation',
    'memory', 'multi_affection', 'outfit', 'equipment', 'physiology', 'npc_inventory',
    'taming', 'appearance', 'effects', 'bondage', 'fluids', 'sex_exp', 'pregnancy',
    'secrets', 'bloodline', 'history',
];

/** 模块渲染顺序（用户自定义优先，自定义模块追加尾部） */
function getModuleOrder() {
    if (Array.isArray(settings.moduleOrder) && settings.moduleOrder.length) {
        const o = [...settings.moduleOrder];
        if (!o.includes('memory')) o.unshift('memory');   // v4.5：兼容旧设置，记忆模块自动补上
        if (!o.includes('appearance')) {   // v4.9：兼容旧设置，外貌模块自动补上（插在 taming 后）
            const ti = o.indexOf('taming');
            o.splice(ti === -1 ? 1 : ti + 1, 0, 'appearance');
        }
        // v7.5.6：moduleOrder 缺任何开启的内置模块（拖拽保存时该模块正关闭/旧版顺序）→ 按默认顺序位置补插，防「模块从列表消失」
        for (const mk of DEFAULT_MODULE_ORDER) {
            if (o.includes(mk) || !isModuleOn(mk)) continue;
            const di = DEFAULT_MODULE_ORDER.indexOf(mk);
            let inserted = false;
            for (let i = di - 1; i >= 0; i--) {
                const prev = DEFAULT_MODULE_ORDER[i];
                if (o.includes(prev)) { o.splice(o.indexOf(prev) + 1, 0, mk); inserted = true; break; }
            }
            if (!inserted) o.unshift(mk);
        }
        return o;
    }
    const custom = (settings.customModules || []).map(m => m.id);
    return [...DEFAULT_MODULE_ORDER, ...custom];
}

/** 取模块字段定义（用户覆盖优先，否则内置默认） */
function getModuleFieldDefs(moduleKey) {
    const ov = settings.fieldOverrides?.[moduleKey];
    if (Array.isArray(ov) && ov.length) return ov;
    const def = BUILTIN_FIELD_DEFS[moduleKey];
    if (!def) return [];
    return Object.entries(def.fields).map(([key, init]) => {
        const isNum = def.type === 'bar' || def.type === 'num' || (def.nums || []).includes(key) || typeof init === 'number';
        const isStatus = def.type === 'status';
        return {
            key,
            label: FIELD_LABELS[key] || key,
            desc: '',
            min: typeof def.min === 'number' ? def.min : 0,
            max: typeof def.max === 'number' ? def.max : 100,
            step: def.step || 1,
            type: isStatus ? 'status' : (isNum ? 'bar' : 'text'),
            init,
        };
    });
}

/** 自定义模块列表 */
function getCustomModules() {
    return settings.customModules || [];
}

/** 按 id 找模块定义（内置或自定义），找不到返回 null；🧠记忆为特殊模块（v4.5 可排序） */
function getModuleDef(moduleKey) {
    if (moduleKey === 'memory') return { key: 'memory', name: '🧠 记忆', icon: '🧠', custom: false, special: true };
    if (MODULES[moduleKey]) return { ...MODULES[moduleKey], key: moduleKey, custom: false };
    const cm = (settings.customModules || []).find(m => m.id === moduleKey);
    return cm ? { ...cm, key: moduleKey, custom: true } : null;
}

/** 模块是否开启（内置看 settings.modules，自定义看其 on 开关） */
function isModuleOn(moduleKey) {
    if (moduleKey === 'memory') return settings.modules['memory'] !== false;   // M4.4.1 修复：memory 是 special 模块（不在 MODULES），走 settings 开关；默认开
    if (MODULES[moduleKey]) return settings.modules[moduleKey] !== false;
    const cm = (settings.customModules || []).find(m => m.id === moduleKey);
    return cm ? cm.on !== false : false;
}

// v7.5 组级字段开关：模块内子项分组，组关 = 面板不显示 + 协议不注入；数据保留，重开即回
function getGroups(mk) {
    if (mk === 'appearance') return BUILTIN_FIELD_DEFS.appearance?.groups || null;
    return getModuleDef(mk)?.groups || null;
}
function groupOn(mk, gname) {
    const fg = settings.fieldGroups?.[mk];
    if (!fg) return true;                 // 旧设置无配置 = 全开
    return fg[gname] !== false;           // undefined = 开
}
function fieldOn(mk, fieldKey) {
    const groups = getGroups(mk);
    if (!groups) return true;
    for (const [gname, keys] of Object.entries(groups)) {
        if (keys.includes(fieldKey)) return groupOn(mk, gname);
    }
    return true;                          // 不属于任何组 = 常显
}
/** v7.5 协议按组过滤：protocol 文本里【组名】标记的段，组关的整段删除；无标记/未知组名保留 */
function filterProtocolByGroups(mk, text) {
    const groups = getGroups(mk);
    if (!groups || !text) return text;
    let out = '';
    let pos = 0;
    while (true) {
        const start = text.indexOf('【', pos);
        if (start === -1) { out += text.slice(pos); break; }
        out += text.slice(pos, start);
        const endB = text.indexOf('】', start);
        if (endB === -1) { out += text.slice(start); break; }
        const gname = text.slice(start + 1, endB);
        const nextSeg = text.indexOf('【', endB + 1);
        const segEnd = nextSeg === -1 ? text.length : nextSeg;
        const known = Object.prototype.hasOwnProperty.call(groups, gname);
        if (!known || groupOn(mk, gname)) out += text.slice(start, segEnd);
        pos = segEnd;
    }
    return out;
}

/** 新自定义模块 id */
function newCustomModuleId() {
    return 'cm_' + Date.now().toString(36).slice(-6);
}

/** 应用自定义字段到状态树（按路径写入初始值） */
function applyCustomFields(state) {
    for (const f of settings.customFields || []) {
        if (!f || !f.path) continue;
        const parts = String(f.path).split('.');
        let cur = state;
        for (let i = 0; i < parts.length - 1; i++) {
            const p = parts[i];
            if (!cur[p] || typeof cur[p] !== 'object') cur[p] = {};
            cur = cur[p];
        }
        const key = parts[parts.length - 1];
        if (cur && typeof cur === 'object' && !(key in cur)) {
            cur[key] = f.init !== undefined ? f.init : (f.type === 'bar' || f.type === 'num' ? 0 : '');
        }
    }
    return state;
}

/** 按路径取值 */
function getValueByPath(obj, path) {
    const parts = String(path).split('.');
    let cur = obj;
    for (const p of parts) {
        if (!cur || typeof cur !== 'object') return undefined;
        cur = cur[p];
    }
    return cur;
}

/** 动态注册 NPC：状态块路径中出现不存在的 npc_ 实体时自动创建（LLM 剧情驱动） */
/** v4.10.1 玩家名不可作为 NPC 实体（LLM 误初始化防御：修仙书曾出现 npc_玩家名 → 玩家名记忆三桶） */
function isPlayerNpcPath(path) {
    const s = String(path || '');
    if (!s.startsWith('npc_')) return false;
    const n = s.slice(4).split('.')[0];
    const p = (name1 && name1.trim()) || '';
    return n === p || n === '{{user}}' || n === '玩家' || n === 'User' || n === 'user';
}

function ensureNpcEntity(path) {
    if (!worldState) return;
    const parts = String(path).split('.');
    const key = parts[0];
    if (!key || !key.startsWith('npc_')) return;
    if (isPlayerNpcPath(key)) return;   // v4.10.1：玩家名实体拒绝创建
    if (worldState[key] && typeof worldState[key] === 'object') return;
    const name = key.slice(4) || '未知';
    worldState[key] = buildNpcInitial(name, false);
}

/** 应用增量 diff */
function applyDiff(diff) {
    const changes = [];
    if (!diff || typeof diff !== 'object') return changes;

    // 递归展开嵌套对象（LLM 偶发写 {"world":{"time":"辰时"}} 而非 world.time——展开成点号平铺）
    const flattenSet = (path, value, out) => {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            for (const [k, v] of Object.entries(value)) flattenSet(path + '.' + k, v, out);
            return;
        }
        if (isPlayerNpcPath(path)) return;
        ensureNpcEntity(path);
        const { obj, key } = resolvePath(worldState, path);
        obj[key] = clampValue(path, value);
        out.push({ path, op: 'set', value: obj[key] });
    };

    for (const [path, value] of Object.entries(diff.set || {})) {
        flattenSet(path, value, changes);
        // v7.1：LLM 把玩家性别 set 成 female → 自动补女性专属字段（auto 推断不出时靠 LLM 剧情判定）
        if (path === 'player.gender' && value === 'female') {
            autoCompletePlayerGender(changes);
        }
    }
    for (const [path, delta] of Object.entries(diff.inc || {})) {
        if (typeof delta !== 'number') continue;
        if (isPlayerNpcPath(path)) { console.warn('[WorldState] ⚠️ 拦截玩家名NPC路径:', path); continue; }
        ensureNpcEntity(path);
        const { obj, key } = resolvePath(worldState, path);
        const old = typeof obj[key] === 'number' ? obj[key] : 0;
        obj[key] = clampValue(path, old + delta);
        changes.push({ path, op: 'inc', delta, value: obj[key] });
    }
    for (const [path, n] of Object.entries(diff.add || {})) {
        if (isPlayerNpcPath(path)) { console.warn('[WorldState] ⚠️ 拦截玩家名NPC路径:', path); continue; }
        const { obj, key } = resolvePath(worldState, path);
        if (n && typeof n === 'object' && !Array.isArray(n)) {
            // 显式 add 实体对象：直接创建
            // v7.5.15：统一 npcKey（LLM 偶发写 {"add":{"小美":{...}}} 不带 npc_ 前缀 → 原逻辑存到 worldState.小美 幽灵实体，面板不识别）
            const npcKey = path.startsWith('npc_') ? path : ('npc_' + path);
            if (!worldState[npcKey]) {
                const npcName = n.name || path.slice(4) || key;
                const base = buildNpcInitial(npcName, false);
                Object.assign(base, n);
                if (!base.name) base.name = npcName;
                worldState[npcKey] = base;
                changes.push({ path: npcKey, op: 'add-entity', value: n });
                continue;
            }
            obj[key] = n;
            changes.push({ path, op: 'add-entity', value: n });
        } else if (typeof n === 'number') {
            ensureNpcEntity(path);
            const old = typeof obj[key] === 'number' ? obj[key] : 0;
            obj[key] = clampValue(path, old + n);
            changes.push({ path, op: 'add', delta: n, value: obj[key] });
        }
    }
    for (const path of diff.del || []) {
        const { obj, key } = resolvePath(worldState, path);
        if (key in obj) {
            delete obj[key];
            changes.push({ path, op: 'del' });
        }
    }
    // v7.5.21 A-JSONPatch：diff.patch（RFC6902 兼容格式）与旧格式并存，逐一应用
    for (const op of (diff.patch || [])) {
        changes.push(...applyJsonPatchOp(op));
    }
    // v7.5.22：D20检定——解析端掷骰（学自MVU规则引擎：DC锁定 + d20 由解析端生成/校验，模型不可自行脑补成败）
    if (diff.check && settings.d20 && settings.d20.on) {
        const res = rollD20Check(diff.check);
        lastCheckResult = res;
        changes.push({ path: 'check', op: 'check', value: res });
    }
    ensureNpcDefaults(); // 新实体补齐模块字段
    // 状态更新自动解除隐藏：LLM 更新了角色 → 卡片重新显示
    for (const c of changes) {
        if (c.path.startsWith('npc_')) {
            const npcKey = c.path.split('.')[0];
            if (worldState[npcKey] && worldState[npcKey]._cardHidden) {
                worldState[npcKey]._cardHidden = false;
            }
        }
    }
    return changes;
}

/** v7.5.22：D20检定掷骰——解析端唯一真随机源（学自MVU规则引擎）；DC锁定（默认/钳制），天然20必成、天然1必败 */
function rollD20Check(c) {
    const cfg = settings.d20 || {};
    const who = (c && typeof c.who === 'string' && c.who) ? c.who : '未指定';
    const skill = (c && typeof c.skill === 'string' && c.skill) ? c.skill : '检定';
    const reason = (c && typeof c.reason === 'string' && c.reason) ? c.reason : '';
    let dc = Number(c && c.dc);
    if (!Number.isFinite(dc)) dc = Number(cfg.defaultDC) || 12;
    const lo = Number(cfg.minDC), hi = Number(cfg.maxDC);
    if (Number.isFinite(lo)) dc = Math.max(lo, dc);
    if (Number.isFinite(hi)) dc = Math.min(hi, dc);
    let mod = Number(c && c.mod);
    if (!Number.isFinite(mod)) mod = 0;
    const roll = 1 + Math.floor(Math.random() * 20);   // 1~20
    const total = roll + mod;
    const nat = roll === 20 ? 'critical' : (roll === 1 ? 'fumble' : null);
    const pass = nat === 'critical' ? true : (nat === 'fumble' ? false : total >= dc);
    return { ts: Date.now(), who, skill, reason, dc, mod, roll, total, nat, pass };
}

/** 检定结果 → 人话（注入【CHECK RESULT】 + 📜记录） */
function formatCheckResult(r) {
    if (!r) return '';
    const whoTxt = r.who === 'player' ? '玩家' : r.who;
    const natTxt = r.nat === 'critical' ? '（天然20·大成功）' : (r.nat === 'fumble' ? '（天然1·大失败）' : '');
    const modTxt = r.mod ? (r.mod > 0 ? '+' + r.mod : String(r.mod)) : '';
    return `${whoTxt} ${r.skill}检定：d20[${r.roll}]${modTxt}=${r.total} vs DC${r.dc} → ${r.pass ? '✅成功' : '❌失败'}${natTxt}${r.reason ? '（' + r.reason + '）' : ''}`;
}

/** 提取最后一个 ```json {...} ``` 块 */
/** v4.8 加固：①嵌套格式自动扁平化（{"world":{"set":{...}}} → set 的 world.* 路径）
 *  ②重复操作键合并而非覆盖（顶层键扫描器替代裸 JSON.parse，last-wins 丢数据根治） */
function extractDiff(text) {
    if (!text) return null;
    // 支持一条回复多个状态块：全部解析并合并（用户反馈：第二个角色出场不更新=多块只取第一个）
    // v7.5.21 A-JSONPatch：围栏后块内容用括号配对扫描（支持 {...} 旧格式 与 [...] JSONPatch 数组块）
    const re = /```(?:json)?\s*/g;
    const OPS = ['set', 'inc', 'add', 'del'];
    let merged = null;
    let sawAnyJson = false;   // v7.3：出现过「可解析的 JSON 块」（空块 {} / memory-only 也算——协议要求无变化也输出 {}）

    /** 顶层键扫描：把 {...} 文本拆成 [{key, valueText}]，重复键全部保留（JSON.parse 会丢） */
    function topLevelEntries(t) {
        const entries = [];
        const n = t.length;
        const readString = (pos) => {
            let j = pos + 1, out = '';
            while (j < n) {
                const c = t[j];
                if (c === '\\') { out += t[j + 1]; j += 2; continue; }
                if (c === '"') return [out, j + 1];
                out += c; j++;
            }
            return [out, j];
        };
        let i = t.indexOf('{');
        if (i === -1) return entries;
        i++;
        while (i < n) {
            while (i < n && /[\s,]/.test(t[i])) i++;
            if (i >= n || t[i] === '}') break;
            if (t[i] !== '"') { i++; continue; }   // 容忍垃圾字符
            const [key, afterKey] = readString(i);
            i = afterKey;
            while (i < n && /\s/.test(t[i])) i++;
            if (t[i] !== ':') continue;
            i++;
            while (i < n && /\s/.test(t[i])) i++;
            const vStart = i;
            let d = 0, inStr = false, esc = false;
            while (i < n) {
                const c = t[i];
                if (inStr) {
                    if (esc) esc = false;
                    else if (c === '\\') esc = true;
                    else if (c === '"') inStr = false;
                } else {
                    if (c === '"') inStr = true;
                    else if (c === '{' || c === '[') d++;
                    else if (c === '}' || c === ']') { if (d === 0) break; d--; }
                    else if (c === ',' && d === 0) break;
                }
                i++;
            }
            entries.push({ key, valueText: t.slice(vStart, i).trim() });
            if (t[i] === '}') break;
        }
        return entries;
    }

    /** 解析一个操作值（容错尾逗号），合并进 merged[op]，可带路径前缀（嵌套扁平化用） */
    function mergeOpValue(op, valueText, prefix) {
        let v;
        try { v = JSON.parse(valueText.replace(/,\s*([}\]])/g, '$1')); }
        catch (e) { console.warn('[WorldState] 状态块片段解析失败(' + op + '):', e.message); return; }
        sawAnyJson = true;   // v7.3：能解析出 JSON = 有合法状态块（空对象也算）
        if (op === 'del') {
            if (Array.isArray(v)) {
                if (!merged.del) merged.del = [];
                merged.del.push(...v.map(p => prefix ? prefix + '.' + p : p));
            } else if (v && typeof v === 'object') {
                // v7.1.1 容错：LLM 偶发写对象格式 {"del":{"path":值}} → 取键当路径（实测：LLM 输出 "del":{"npc_小美.affections.family":57}）
                if (!merged.del) merged.del = [];
                for (const p of Object.keys(v)) merged.del.push(prefix ? prefix + '.' + p : p);
            }
            return;
        }
        if (!v || typeof v !== 'object' || Array.isArray(v)) return;
        if (!merged[op]) merged[op] = {};
        for (const [p, val] of Object.entries(v)) merged[op][prefix ? prefix + '.' + p : p] = val;
    }

    while (true) {
        const fm = re.exec(text);
        if (!fm) break;
        // 从围栏后提取括号配对的 JSON 块（支持 {...} 旧格式 与 [...] JSONPatch 数组块）
        let i = re.lastIndex;
        while (i < text.length && /\s/.test(text[i])) i++;
        if (i >= text.length) break;
        const open = text[i];
        if (open !== '{' && open !== '[') continue;   // 非 JSON 状态块跳过
        let depth = 0, inStr = false, esc = false, j = i;
        for (; j < text.length; j++) {
            const c = text[j];
            if (inStr) {
                if (esc) esc = false;
                else if (c === '\\') esc = true;
                else if (c === '"') inStr = false;
            } else {
                if (c === '"') inStr = true;
                else if (c === '{' || c === '[') depth++;
                else if (c === '}' || c === ']') {
                    depth--;
                    if (depth === 0) { j++; break; }
                }
            }
        }
        const blockText = text.slice(i, j);
        const fenceEnd = text.indexOf('```', j);
        re.lastIndex = fenceEnd === -1 ? text.length : fenceEnd + 3;
        if (!merged) merged = {};

        // v7.5.21 A-JSONPatch 数组块：[{op,path,value}...] 或空数组 []（等价空块 {}）→ diff.patch
        if (open === '[') {
            try {
                const arr = JSON.parse(blockText.replace(/,\s*([}\]])/g, '$1'));
                sawAnyJson = true;
                if (Array.isArray(arr)) {
                    for (const op of arr) {
                        if (!op || typeof op !== 'object' || !JSONPATCH_OPS.includes(op.op)) continue;
                        const p = jsonPointerToDot(op.path);
                        if (!p) continue;   // 根 "/" 或非法指针跳过
                        const entry = { op: op.op, path: p };
                        if ('value' in op) entry.value = op.value;
                        if (op.from !== undefined) { const f = jsonPointerToDot(op.from); if (f) entry.from = f; }
                        if (!merged.patch) merged.patch = [];
                        merged.patch.push(entry);
                    }
                }
            } catch (e) { console.warn('[WorldState] JSONPatch 块解析失败:', e.message); }
            continue;
        }

        const entries = topLevelEntries(blockText);
        if (!entries.length) {   // 扫描器兜底：退回裸 parse（保持旧行为）
            try {
                const d = JSON.parse(blockText.replace(/,\s*([}\]])/g, '$1'));
                if (d && typeof d === 'object') {
                    sawAnyJson = true;   // v7.3：空块 {} / 无操作纯对象也算合法状态块
                    for (const op of OPS) if (d[op]) mergeOpValue(op, JSON.stringify(d[op]), '');
                }
            } catch (e) { console.warn('[WorldState] JSON 解析失败:', e.message); }
            continue;
        }
        const opSeen = {};
        for (const { key, valueText } of entries) {
            if (OPS.includes(key)) {
                opSeen[key] = (opSeen[key] || 0) + 1;   // 重复键也照常合并（A2）
                mergeOpValue(key, valueText, '');
            } else if (key === 'memory') {
                sawAnyJson = true;   // v7.3：memory-only 块合法（记忆引擎自行解析）
                // 交给 memory-engine 自行从原文解析，这里跳过
            } else if (key === 'summary') {
                sawAnyJson = true;   // v7.4.4：summary 块合法（总结引擎自行解析）——原代码不认识它，每次都打「⚠️忽略无法识别的顶层键」噪音
                // 交给 summary 引擎从原文解析，这里跳过
            } else if (key === 'check') {
                // v7.5.22：D20检定——合并进 diff.check 交 applyDiff 掷骰（解析端生成/校验）
                sawAnyJson = true;
                try {
                    const v = JSON.parse(valueText.replace(/,\s*([}\]])/g, '$1'));
                    merged.check = v;   // 原样存（含非对象——格式合法性由 validateStateBlock 把关，防手滑）
                } catch (e) { console.warn('[WorldState] check 检定解析失败:', e.message); }
            } else {
                // A1：嵌套格式扁平化 {"world":{"set":{...}}} → set 的 world.* 路径
                try {
                    const v = JSON.parse(valueText.replace(/,\s*([}\]])/g, '$1'));
                    if (v && typeof v === 'object' && !Array.isArray(v)) {
                        const subOps = Object.keys(v).filter(k => OPS.includes(k));
                        if (subOps.length) {
                            for (const so of subOps) mergeOpValue(so, JSON.stringify(v[so]), key);
                            console.log('[WorldState] ✅ 嵌套格式已扁平化: ' + key + ' → ' + subOps.join(','));
                        } else {
                            console.warn('[WorldState] ⚠️ 忽略无法识别的顶层键: ' + key);
                        }
                    }
                } catch (e) { console.warn('[WorldState] 嵌套键解析失败(' + key + '):', e.message); }
            }
        }
        const dups = Object.entries(opSeen).filter(([, c]) => c > 1);
        if (dups.length) console.log('[WorldState] ✅ 重复操作键已合并: ' + dups.map(([k, c]) => k + '×' + c).join(','));
    }
    // v7.3：有合法 JSON 块但无操作 → 返回 {}（空块合法，格式校验通过）；全部解析失败 → null
    return sawAnyJson ? (merged || {}) : merged;
}

// ============================================================
// v7.5.19 强制字段缺失检测（学自道渊 mvu_update「强制更新提醒」）
// ============================================================
/** 检测状态块是否缺「每轮必更字段」（时间/地点/在场角色）。
 *  纯软提示：格式合法但字段缺失 → 返回缺失清单，不拦截状态应用。
 *  事件触发类字段（player.* 金钱/体力/好感等「剧情有变必更」）无法静态判定是否该变，靠提示词声明，不在此检测。
 *  @returns {string[]} 缺失字段清单（空数组 = 合规）
 */
function detectMandatoryMissing(diff, mesText) {
    const missing = [];
    if (!diff || typeof diff !== 'object') return missing;
    const mods = enabledModules();
    // 空状态块：无任何 set/inc/add/del/patch 操作（memory-only 块也算）——最严重，直接报
    const hasAnyOp = (diff.set && Object.keys(diff.set).length)
        || (diff.inc && Object.keys(diff.inc).length)
        || (diff.add && Object.keys(diff.add).length)
        || (diff.del && (Array.isArray(diff.del) ? diff.del.length : Object.keys(diff.del).length))
        || (diff.patch && diff.patch.length);
    if (!hasAnyOp) {
        missing.push('空状态块（无任何字段更新）');
        return missing;
    }
    // v7.5.21 A-JSONPatch：patch 路径参与字段检测
    const patchPaths = new Set((diff.patch || []).map(op => op.path).filter(Boolean));
    // 时间每轮必更（v7.5.17 已强制 TIME MUST ADVANCE，这里解析端兜底检测）
    if (mods.world && groupOn('world', '时间')) {
        const hasTime = (diff.set && 'world.time' in diff.set) || (diff.inc && 'world.time' in diff.inc) || patchPaths.has('world.time');
        if (!hasTime) missing.push('时间');
    }
    // 地点每轮必写（即使没移动也要 set 当前地点——防止整轮只更新角色不碰世界）
    if (mods.world && groupOn('world', '地点')) {
        const hasLoc = (diff.set && 'world.location' in diff.set) || (diff.inc && 'world.location' in diff.inc) || patchPaths.has('world.location');
        if (!hasLoc) missing.push('地点');
    }
    // 在场角色至少更新一个属性：正文提到「已登记 NPC」但状态块没动它 → 报缺（新角色 init 走 add，天然不误报）
    if (mods.npc_core && mesText) {
        const touchedNpc = new Set();
        for (const op of ['set', 'inc', 'add']) {
            if (!diff[op] || typeof diff[op] !== 'object') continue;
            for (const p of Object.keys(diff[op])) {
                const head = String(p).split('.')[0];
                if (head.startsWith('npc_')) touchedNpc.add(head);
            }
        }
        // del 也算更新（删除角色/字段 = 处理过该角色）
        if (diff.del) {
            const dels = Array.isArray(diff.del) ? diff.del : Object.keys(diff.del);
            for (const p of dels) {
                const head = String(p).split('.')[0];
                if (head.startsWith('npc_')) touchedNpc.add(head);
            }
        }
        // v7.5.21 A-JSONPatch：patch 路径也算更新
        for (const p of patchPaths) {
            const head = String(p).split('.')[0];
            if (head.startsWith('npc_')) touchedNpc.add(head);
        }
        const presentNpc = [];
        for (const [key, val] of Object.entries(worldState || {})) {
            if (!key.startsWith('npc_') || !val || typeof val !== 'object') continue;
            const nm = val.name;
            if (nm && String(nm).length >= 2 && mesText.includes(String(nm)) && !touchedNpc.has(key)) {
                presentNpc.push(nm);
            }
        }
        if (presentNpc.length) missing.push('在场角色未更新(' + presentNpc.slice(0, 3).join('、') + ')');
    }
    // v7.5.22：D20模式——正文提到检定/掷骰但状态块没带 check → 软提示（「关键判定强制走检定」的解析端兜底）
    if (settings.d20 && settings.d20.on && mesText && !diff.check && /检定|掷骰|骰子|roll|d20/i.test(mesText)) {
        missing.push('正文提到检定但状态块缺 check 键（关键判定必须走检定）');
    }
    return missing;
}

/** v7.5.21 D-三层性格模型：情绪突变软提示（道渊 NPC 情绪稳定规则解析端兜底）——不拦截应用，只提醒。
 *  ① traits 是性格天花板：set/patch 写 npc_*.traits.* → 提醒不可被事件改写
 *  ② mood 跳变：pulse.mood / 平铺 mood 跨多级（梯度≥5，如 calm→love / 情绪反转）→ 提醒需剧情铺垫
 *  ③ affection/trust 突变：单轮 |Δ|≥30 → 提醒
 *  ④ pulse.excitement 突变：单轮 |Δ|≥50 → 提醒（情绪自然回落靠每轮衰减，不靠骤降）
 *  @returns {string[]} 突变清单（空数组 = 合规）
 */
function detectEmotionJump(diff) {
    const jumps = [];
    if (!diff || typeof diff !== 'object') return jumps;
    const sets = (diff.set && typeof diff.set === 'object') ? diff.set : {};
    const incs = (diff.inc && typeof diff.inc === 'object') ? diff.inc : {};
    // 情绪渐变序（近似：低落→平静→好奇→愉悦→高涨→强烈）——跨 ≥3 级视为突变
    const MOOD_GRADIENT = ['fear', 'sad', 'cold', 'tired', 'calm', 'neutral', 'curious', 'shy', 'happy', 'joy', 'excited', 'flustered', 'angry', 'love'];
    const npcName = p => String(p).split('.')[0].replace(/^npc_/, '');
    // 当前世界状态里该路径的旧值（detectEmotionJump 在 applyDiff 之前调用，worldState 还是上一轮）
    const prevVal = (p) => {
        const npc = (worldState && worldState[String(p).split('.')[0]]) || null;
        if (!npc || typeof npc !== 'object') return undefined;
        let cur = npc;
        for (const s of String(p).split('.').slice(1)) {
            if (!cur || typeof cur !== 'object') return undefined;
            cur = cur[s];
        }
        return cur;
    };
    // ① traits 天花板改写（set + patch；add 完整初始化含 traits 是合法首登场设定，不提醒）
    const traitsWrites = [];
    for (const p of Object.keys(sets)) if (/^npc_[^.]+\.traits\./.test(p)) traitsWrites.push(p);
    for (const op of (diff.patch || [])) {
        if (!op || !op.path) continue;
        const p = String(op.path).replace(/^\//, '').replace(/\//g, '.');
        if (/^npc_[^.]+\.traits\./.test(p)) traitsWrites.push(p);
    }
    if (traitsWrites.length) {
        jumps.push('⚠️ ' + traitsWrites.slice(0, 3).map(npcName).join('、') + ' 的 traits 被改写——性格天花板不可被事件改写');
    }
    // ② mood 跳变
    for (const [p, v] of Object.entries(sets)) {
        if (!/^npc_[^.]+\.(pulse\.mood|mood)$/.test(p) || typeof v !== 'string') continue;
        const prev = prevVal(p);
        const pi = MOOD_GRADIENT.indexOf(prev), ni = MOOD_GRADIENT.indexOf(v);
        if (prev !== undefined && pi >= 0 && ni >= 0 && Math.abs(ni - pi) >= 5) {
            jumps.push('⚠️ ' + npcName(p) + ' 情绪突变：' + prev + ' → ' + v + '（需剧情铺垫，禁止无铺垫反转）');
        }
    }
    // ③ affection/trust 突变（set 或 inc 都查，旧平铺与新三层路径都覆盖）
    const relCheck = (p) => {
        const prev = prevVal(p);
        if (Object.prototype.hasOwnProperty.call(incs, p)) {
            const d = Number(incs[p]) || 0;
            if (Math.abs(d) >= 30) jumps.push('⚠️ ' + npcName(p) + ' 关系值单轮变动 ' + (d > 0 ? '+' : '') + d + '（|Δ|≥30，需剧情铺垫）');
        } else {
            const nv = Number(sets[p]);
            if (typeof prev === 'number' && Number.isFinite(nv) && Math.abs(nv - prev) >= 30) {
                jumps.push('⚠️ ' + npcName(p) + ' 关系突变：' + prev + ' → ' + nv + '（单轮 |Δ|≥30，需剧情铺垫）');
            }
        }
    };
    for (const p of Object.keys(sets)) if (/^npc_[^.]+\.(dispositions\.affection|dispositions\.trust|affection|trust)$/.test(p)) relCheck(p);
    for (const p of Object.keys(incs)) if (/^npc_[^.]+\.(dispositions\.affection|dispositions\.trust|affection|trust)$/.test(p)) relCheck(p);
    // ④ pulse.excitement 突变（兴奋度是涨落最快的层，单轮 50+ 仍属异常）
    for (const p of Object.keys(sets)) {
        if (!/^npc_[^.]+\.pulse\.excitement$/.test(p)) continue;
        const prev = prevVal(p), nv = Number(sets[p]);
        if (typeof prev === 'number' && Number.isFinite(nv) && Math.abs(nv - prev) >= 50) {
            jumps.push('⚠️ ' + npcName(p) + ' 兴奋度突变：' + prev + ' → ' + nv);
        }
    }
    for (const p of Object.keys(incs)) {
        if (!/^npc_[^.]+\.pulse\.excitement$/.test(p)) continue;
        const d = Number(incs[p]) || 0;
        if (Math.abs(d) >= 50) jumps.push('⚠️ ' + npcName(p) + ' 兴奋度单轮变动 ' + (d > 0 ? '+' : '') + d);
    }
    return jumps;
}

// ============================================================
// v7.5.21 schema 值校验（学自 MVU Zod：字段类型/范围/枚举，非法值拒绝+反馈）
// ============================================================
/** 按 schema 校验 diff 的 set/add 值——数值不会被写成字符串/负数/超范围。
 *  inc 不在此校验（增量语义，超范围由 clampValue 钳制容错，拒绝会误伤正常增减）。
 *  @returns {string[]} 错误清单（空数组 = 全合规）
 */
function validateSchemaValues(diff) {
    const errs = [];
    const checkValue = (path, value) => {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            // 嵌套对象（set 嵌套 / add 完整角色对象）→ 递归展开路径校验（与 applyDiff flattenSet 一致）
            for (const [k, v] of Object.entries(value)) checkValue(path + '.' + k, v);
            return;
        }
        const conf = getSchemaFor(path);
        if (!conf) return;
        if (conf.type === 'int') {
            if (typeof value !== 'number' || Number.isNaN(value)) {
                errs.push(`${path} 应为数字，收到 "${value}"`);
            } else if (!Number.isInteger(value)) {
                errs.push(`${path} 应为整数，收到 ${value}`);
            } else {
                if (typeof conf.min === 'number' && value < conf.min) errs.push(`${path} 不能小于 ${conf.min}，收到 ${value}`);
                if (typeof conf.max === 'number' && value > conf.max) errs.push(`${path} 不能大于 ${conf.max}，收到 ${value}`);
            }
        } else if (conf.type === 'bool') {
            if (typeof value !== 'boolean') errs.push(`${path} 应为 true/false，收到 "${value}"`);
        } else if (conf.type === 'enum') {
            if (!conf.enum.includes(value)) errs.push(`${path} 只允许 ${conf.enum.join('/')}，收到 "${value}"`);
        }
    };
    for (const op of ['set', 'add']) {
        if (!diff[op] || typeof diff[op] !== 'object') continue;
        for (const [p, v] of Object.entries(diff[op])) checkValue(p, v);
    }
    // v7.5.21：JSONPatch add/replace 的 value 同样过 schema 校验（与旧格式全链路一致；A-协议对齐后自动生效）
    for (const p of diff.patch || []) {
        if ((p.op === 'add' || p.op === 'replace') && p.path && p.value !== undefined) checkValue(p.path, p.value);
    }
    return errs;
}

// ============================================================
// v7.3 状态块格式校验（用户需求：格式不对 → 看板娘弹气泡+重新生成；对才更新状态/记忆）
// ============================================================
/** 校验一条 AI 消息的状态块格式。
 *  @returns {null|{ok:true}} 通过 或 {ok:false, reason, detail, hasBlock}
 *  reason: no-block(无状态块) | bad-json(JSON坏) | bad-op(未知操作键) | bad-inc(inc非数字) | bad-del(del格式错) | bad-path(路径非法) | bad-value(schema值非法)
 */
function validateStateBlock(mesText) {
    const text = String(mesText || '');
    // v7.4.3：思维链侧漏检测——协议要求思考包在 <think> 标签内、正文零思考词（注入第1953行）。
    // LLM 偶发把「意图解析：」裸输出在正文开头（实测：测试猫娘#7 思维链整个漏进正文，笑死）。
    // 特征：状态块前出现「意图解析：」/「好的，让我」等思考词，且 <think> 标签不配对。
    {
        const openThinks = (text.match(/<think>/g) || []).length;
        const closeThinks = (text.match(/<\/think>/g) || []).length;
        // 有思考痕迹但标签不配对 → 侧漏（漏了开头或漏了结尾）
        const hasThinkTrace = /<think>|<\/think>|意图解析：|任务调度|状态引擎专家|色情写手.*我|作为.*专家/.test(text);
        const unbalanced = openThinks !== closeThinks;
        // 正文开头（第一个状态块之前）直接是意图解析 → 裸思考没包标签
        const jsonStart = text.indexOf('```json');
        const prefix = jsonStart === -1 ? text : text.slice(0, jsonStart);
        const bareIntent = /意图解析：/.test(prefix) && openThinks === 0;
        if (hasThinkTrace && (unbalanced || bareIntent)) {
            return { ok: false, reason: 'chain-leak', detail: '思维链侧漏：思考内容（意图解析等）漏进了正文，没包在 <think> 标签内' };
        }
    }
    // v7.4.7：完全没有代码围栏 → 报 no-block（协议要求每轮必须输出三个 JSON 块；LLM 偶发只写正文——用户实测）
    // 开场白（first_mes）由调用方 hasUserBefore 跳过校验，这里不再放行
    if (!/```/.test(text)) return { ok: false, reason: 'no-block', detail: 'LLM 只输出了正文，没有输出 ```json 状态块（协议要求每轮必须有）' };
    // 有围栏但没有 json 状态块
    const hasJsonBlock = /```(?:json)?\s*[\[{]/.test(text);
    if (!hasJsonBlock) return { ok: false, reason: 'no-block', detail: '消息里有代码块，但没有 ```json 状态块' };
    // v7.3.1：围栏反引号数量错误（``json / ````json）→ 直接报（实测 LLM 打错成两个反引号，extractDiff 静默跳过）
    const fenceBad = (text.match(/`{2,4}json/g) || []).filter(f => f !== '```json');
    if (fenceBad.length) return { ok: false, reason: 'bad-json', detail: `状态块围栏格式错误：${fenceBad[0]}（应为三个反引号 \`\`\`json）` };
    // v7.3.2：逐块校验所有 ```json 状态块——抓「未闭合残缺块」（有 ```json 开头但无闭合 }/```，extractDiff 只认完整块会跳过）
    // v7.5.21 A-JSONPatch：数组块 [{op,path,...}] 走 JSONPatch 专项校验（op 白名单/路径格式/from/value/schema 值）
    {
        const openRe = /```json\s*/g;
        let om;
        while ((om = openRe.exec(text))) {
            // 提取从 ```json 后到下一个 ```（或文本末尾）的内容
            const rest = text.slice(om.index + om[0].length);
            const closeIdx = rest.indexOf('```');
            const content = (closeIdx === -1 ? rest : rest.slice(0, closeIdx)).trim();
            if (!content) continue;
            if (content.startsWith('{')) {
                try { JSON.parse(content.replace(/,\s*([}\]])/g, '$1')); }
                catch (e) { return { ok: false, reason: 'bad-json', detail: '状态块 JSON 解析失败（括号不配对/内容截断）' }; }
                continue;
            }
            if (!content.startsWith('[')) continue;   // 非状态块跳过
            let arr;
            try { arr = JSON.parse(content.replace(/,\s*([}\]])/g, '$1')); }
            catch (e) { return { ok: false, reason: 'bad-json', detail: 'JSONPatch 块 JSON 解析失败（括号不配对/内容截断）' }; }
            if (!Array.isArray(arr)) return { ok: false, reason: 'bad-json', detail: '状态块数组必须是 JSONPatch 操作数组' };
            for (const op of arr) {
                if (!op || typeof op !== 'object' || !JSONPATCH_OPS.includes(op.op)) {
                    return { ok: false, reason: 'bad-op', detail: `JSONPatch 未知操作: ${op && op.op}（支持 ${JSONPATCH_OPS.join('/')}）` };
                }
                const rawPath = op.path;
                if (typeof rawPath !== 'string' || !rawPath.startsWith('/') || rawPath === '/') {
                    return { ok: false, reason: 'bad-op', detail: `JSONPatch 路径非法: ${rawPath}（须以 / 开头且不能是根 /）` };
                }
                if ((op.op === 'move' || op.op === 'copy') && typeof op.from !== 'string') {
                    return { ok: false, reason: 'bad-op', detail: `JSONPatch ${op.op} 缺少 from` };
                }
                if ((op.op === 'add' || op.op === 'replace' || op.op === 'test' || op.op === 'inc') && !('value' in op)) {
                    return { ok: false, reason: 'bad-op', detail: `JSONPatch ${op.op} 缺少 value` };
                }
                // schema 值校验（inc 走 clamp 容错不拒；remove/move/copy 无值语义）
                if (op.op === 'add' || op.op === 'replace' || op.op === 'test') {
                    const dot = jsonPointerToDot(rawPath);
                    const conf = dot ? getSchemaFor(dot) : null;
                    if (conf && !patchValueValid(dot, op.value, conf)) {
                        return { ok: false, reason: 'bad-value', detail: `JSONPatch ${op.op} ${dot} 的值不符合字段规则` };
                    }
                }
            }
        }
    }
    // 解析（extractDiff 内部已做 repairJson 机械修复；空块 {} 返回 {} 合法，全坏才返回 null）
    const diff = extractDiff(text);
    if (!diff) return { ok: false, reason: 'bad-json', detail: '状态块 JSON 解析失败（可能是括号不配对/内容截断）' };
    // 操作键合法性——直接解析原始 JSON 顶层键（extractDiff 会把未知键当嵌套忽略，这里补抓）
    const ALLOWED_OPS = ['set', 'inc', 'add', 'del', 'memory', 'summary'].concat((settings.d20 && settings.d20.on) ? ['check'] : []);
    try {
        const rawBlock = text.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/);
        if (rawBlock) {
            const rawObj = JSON.parse(rawBlock[1].replace(/,\s*([}\]])/g, '$1'));
            if (rawObj && typeof rawObj === 'object' && !Array.isArray(rawObj)) {
                const rawKeys = Object.keys(rawObj);
                // 未知顶层键（且不是嵌套格式 world/summary 这类容器）→ 报错。合法嵌套：键值里含 OPS
                const unknown = rawKeys.filter(k => !ALLOWED_OPS.includes(k) && !(rawObj[k] && typeof rawObj[k] === 'object' && Object.keys(rawObj[k]).some(sk => ALLOWED_OPS.includes(sk))));
                if (unknown.length) return { ok: false, reason: 'bad-op', detail: `未知操作键: ${unknown.join(', ')}（只允许 ${ALLOWED_OPS.join('/')}）` };
            }
        }
    } catch (e) { /* 原始解析失败——extractDiff 已处理，忽略 */ }
    // inc 值必须数字
    if (diff.inc && typeof diff.inc === 'object') {
        for (const [p, v] of Object.entries(diff.inc)) {
            if (typeof v !== 'number' || Number.isNaN(v)) return { ok: false, reason: 'bad-inc', detail: `inc.${p} 的值 "${v}" 不是数字（inc 只能用数字增减）` };
        }
    }
    // del 必须是数组或对象
    if (diff.del !== undefined && !Array.isArray(diff.del) && (typeof diff.del !== 'object' || diff.del === null)) {
        return { ok: false, reason: 'bad-del', detail: 'del 必须是路径数组 ["npc_xx.yy"] 或对象 {"npc_xx.yy":值}' };
    }
    // 路径格式（set/add 的键必须是点号链）
    const badPaths = [];
    for (const op of ['set', 'add']) {
        if (diff[op] && typeof diff[op] === 'object') {
            for (const p of Object.keys(diff[op])) {
                if (!/^[\w\u4e00-\u9fa5]+(\.[\w\u4e00-\u9fa5]+)*$/.test(p)) badPaths.push(`${op}.${p}`);
            }
        }
    }
    if (badPaths.length) return { ok: false, reason: 'bad-path', detail: `路径格式非法: ${badPaths.slice(0, 3).join(', ')}（应为 模块.字段 点号链）` };
    // v7.5.21：schema 值校验（学自 MVU Zod）——字段类型/范围/枚举，非法值拒绝+反馈给模型
    // 收益：数值不会被写成字符串("50")/负数/超范围（旧版只靠 clampValue 静默钳制，模型不知道写错，下轮继续错）
    const schemaErrs = validateSchemaValues(diff);
    if (schemaErrs.length) {
        return { ok: false, reason: 'bad-value', detail: `字段值非法: ${schemaErrs.slice(0, 3).join('；')}${schemaErrs.length > 3 ? ` 等${schemaErrs.length}处` : ''}` };
    }
    // v7.4.8：add 初始化完整性检查——LLM 初始化新角色时偶发偷懒（只写 name/gender 两个字段就完事）。
    // 用户：初始角色用和更新角色不一样的检查，方便逮偷懒。核心字段缺了 → 报 init-incomplete
    // v7.4.9：升级到子字段级——光有 appearance 键但内容是空对象/只塞1个字段也算偷懒（用户实测：身材外貌没检查到位）
    if (diff.add && typeof diff.add === 'object') {
        // 新角色初始化 = add 键值是「完整角色对象」（非点号路径、非数组），且该角色当前不在世界状态里
        // v7.5.4：要求字段按「开启的模块」过滤——关掉的模块 LLM 不输出，检查也不该要
        const INIT_MOD_MAP = { appearance: 'appearance', outfit: 'outfit', affections: 'multi_affection', taming: 'taming' };
        // v7.5.9：开启的 npc 目标自定义模块也进初始化要求——开了就要初始化，关了不查（用户「包括用户自定义的模块」）
        const cmIds = (settings.customModules || []).filter(cm => cm.target === 'npc' && cm.on !== false).map(cm => cm.id);
        const INIT_REQUIRED = ['name', 'gender', 'age', 'race', 'appearance', 'outfit', 'affections', 'taming']
            .filter(f => {
                const mk = INIT_MOD_MAP[f];
                return !mk || isModuleOn(mk);
            })
            .concat(cmIds);
        // 核心模块的子字段要求：appearance 外貌必须写全关键身材字段（用户点名身材外貌），affections 必须 4 项齐全
        // v7.5.4：子字段按组开关过滤——关掉的组（如私密/性欲）不检查
        const APPERANCE_KEY_FIELDS = ['hair', 'height', 'weight', 'build', 'skin', 'face', 'eyes', 'bust', 'waist', 'hips', 'legs', 'feet'].filter(f => fieldOn('appearance', f));
        const AFFECTION_FIELDS = ['family', 'friendship', 'love', 'lust'].filter(f => fieldOn('multi_affection', f));
        const missingList = [];
        for (const [key, val] of Object.entries(diff.add)) {
            if (!key.startsWith('npc_')) continue;
            if (!val || typeof val !== 'object' || Array.isArray(val)) continue;   // 点号路径/数组 → 不是完整初始化
            if (worldState[key] && typeof worldState[key] === 'object') continue;  // 已有角色 → 是更新不是初始化
            const missing = INIT_REQUIRED.filter(f => !(f in val));
            // 子字段级：appearance 存在但内容偷懒（<3 个关键身材字段非空）→ 也算缺
            // 🚨 v7.5.8：必须加 isModuleOn 守卫——INIT_REQUIRED 过滤后 missing 不含 appearance，
            // 旧守卫 !missing.includes('appearance') 恒 true → 模块没开也查子字段（用户实测「没开外貌身材还在检查」）
            const app = val.appearance;
            if (isModuleOn('appearance') && app && typeof app === 'object' && !Array.isArray(app)) {
                const filled = APPERANCE_KEY_FIELDS.filter(f => {
                    const v = app[f];
                    return v !== undefined && v !== null && v !== '' && (typeof v !== 'object' || Object.keys(v).length > 0);
                }).length;
                if (APPERANCE_KEY_FIELDS.length >= 3 && filled < 3) missing.push('appearance(身材外貌只写了' + filled + '项，至少要有头发/身高/眼睛/身材等' + APPERANCE_KEY_FIELDS.slice(0, 6).join('/') + ')');
            }
            // affections 存在但内容偷懒（缺 4 项中的）→ 也算缺（模块开才查，同理 v7.5.8）
            const aff = val.affections;
            if (isModuleOn('multi_affection') && aff && typeof aff === 'object' && !Array.isArray(aff)) {
                const missingAff = AFFECTION_FIELDS.filter(f => typeof aff[f] !== 'number');
                if (missingAff.length) missing.push('affections(缺' + missingAff.join('/') + ')');
            }
            if (missing.length) missingList.push(`${key}（缺: ${missing.join('；')}）`);
        }
        if (missingList.length) {
            return { ok: false, reason: 'init-incomplete', detail: `新角色初始化不完整: ${missingList.join('、')}（初始化必须含 name/gender/age/race + 外貌身材写全 + affections 四项）` };
        }
    }
    // v7.5.22：D20检定 check 格式校验——关键判定必须走检定，格式错 → 报错重新生成（模型不可手滑）
    if (settings.d20 && settings.d20.on && diff.check !== undefined) {
        const ck = diff.check;
        const ckErr = [];
        if (!ck || typeof ck !== 'object' || Array.isArray(ck)) ckErr.push('check 必须是对象 {"who":"npc_角色名或player","skill":"检定名","dc":难度,"mod":加值}');
        else {
            if (typeof ck.who !== 'string' || !ck.who) ckErr.push('check.who 缺失（谁在检定：npc_角色名 或 player）');
            if (ck.dc !== undefined && (typeof ck.dc !== 'number' || Number.isNaN(ck.dc) || ck.dc < 1 || ck.dc > 30)) ckErr.push('check.dc 必须是 1~30 的数字');
            if (ck.mod !== undefined && (typeof ck.mod !== 'number' || Number.isNaN(ck.mod))) ckErr.push('check.mod 必须是数字（可负）');
        }
        if (ckErr.length) return { ok: false, reason: 'bad-check', detail: ckErr.join('；') };
    }
    return { ok: true };
}

/** v7.3：格式校验总入口——返回 {pass:boolean, err?:{reason,detail}} */
function checkStateBlockFormat(mesText) {
    const mode = settings?.formatCheck || 'strict';
    if (mode === 'off') return { pass: true };
    const r = validateStateBlock(mesText);
    if (r.ok) return { pass: true };
    // loose 模式：只拦「无状态块」+「思维链侧漏」（侧漏是硬伤，宽松也要拦），类型/路径错放行
    if (mode === 'loose' && (r.reason === 'no-block' || r.reason === 'chain-leak')) return { pass: false, err: r };
    if (mode === 'loose') return { pass: true };
    return { pass: false, err: r };
}

// ============================================================
// 事件
// ============================================================
// 2026-08-14：整份快照回退（方案A：回退 + 重放）——状态+记忆+隐藏楼层+chatMetadata 一起恢复
let __wsSwipingMesId = null;   // v7.4.5：swipe 中的 mesId——标记该消息的新变体生成不播报「更新」（回退场景，播报误导）
let __wsRegenerating = false;  // v7.4.5：regenerate 标记——删消息后紧接着的新生成不播报「更新」（用户：重新生成也播报更新，误导）
// v7.4.5：用户拍板——点 > / 重新生成 = 直接回滚到生成前，不做重放/抵消的复杂戏码
// 回滚后：新变体生成走 MESSAGE_RECEIVED 自然应用新 diff；纯切换变体（不生成）回滚到生成前即为正确状态
async function onSwiped(mesId) {
    try {
        __wsSwipingMesId = mesId;   // 记录 swipe 目标，供 onMessageReceived 静默
        lastCheckResult = null;      // v7.5.22：回滚后上一轮检定结果作废（对应消息已消失，防止注入过期结果）
        setTimeout(() => { if (__wsSwipingMesId === mesId) __wsSwipingMesId = null; }, 30000);   // 30s 窗后清除
        // 回滚：整份快照（状态+记忆+隐藏楼层）优先，msgSnapshots/preGenState 兜底
        const full = snapshots.get(mesId);
        let rolledBack = false;
        if (full) {
            // v7.4.6：先同步回滚状态（renderPanel 由末尾统一调用——避免连续两次渲染把滚动位置搞丢）
            if (full.state) {
                worldState = JSON.parse(JSON.stringify(full.state));
                saveState();
                rolledBack = true;
            }
            // 记忆/隐藏楼层/chatMetadata 异步恢复（不阻塞面板刷新）
            restoreSnapshot(full).catch(e => console.warn('[WorldState] swipe 记忆恢复失败:', e));
        } else {
            const snap = msgSnapshots.get(mesId) || preGenState;
            if (snap) {
                worldState = JSON.parse(JSON.stringify(snap));
                saveState();
                rolledBack = true;
            }
        }
        if (rolledBack) {
            console.log(`[WorldState] ↺ swipe 回滚成功 mesId=${mesId}`);
            // v7.4.5：弹可见气泡告诉用户回滚了（不说「更新」——回滚不是更新）
            try { showTalkBubble('↺ 已回滚到消息生成前'); } catch (e) { }
            pushUpdateLog({ ts: Date.now(), who: '⚙️', action: '↺ 回滚', detail: `swipe 回滚到消息生成前` });
        } else {
            console.warn(`[WorldState] ⚠️ swipe 无快照可回滚（mesId=${mesId}）——刷新后首次 swipe 无历史基准，状态保持`);
            pushUpdateLog({ ts: Date.now(), who: '⚙️', action: '⚠️ 未回滚', detail: `swipe 无历史基准（刷新后首次），状态保持` });
        }
    } catch (e) { console.warn('[WorldState] swipe 回滚异常:', e); }
    renderPanel();
}

// 2026-08-14：整份快照工具（状态+记忆+总结隐藏楼层+chatMetadata摘要）
/** 取快照：当前整份状态/记忆/隐藏楼层（key = mesId，chat 数组 index） */
function takeSnapshot(mesId) {
    try {
        if (mesId === undefined || mesId === null) return;
        // 状态：取生成前快照（最准）或当前状态兜底
        const stateSnap = msgSnapshots.get(mesId) || preGenState || worldState;
        // 记忆：整份 entries（memory-engine 提供）
        const memSnap = getMemorySnapshot();
        // 总结隐藏楼层：取走当前记录（take 后清空，防下条消息重复携带）
        const hidden = takeHiddenRanges();
        const metaSummary = (typeof getContext === 'function')
            ? (getContext().chatMetadata?.statspanelSummary ?? null)
            : null;
        snapshots.set(mesId, {
            state: stateSnap ? JSON.parse(JSON.stringify(stateSnap)) : null,
            memory: memSnap,
            hidden: hidden && hidden.length ? hidden : [],
            metaSummary: metaSummary ? JSON.parse(JSON.stringify(metaSummary)) : null,
        });
        // 清理：只留最近 SNAPSHOT_MAX 条
        while (snapshots.size > SNAPSHOT_MAX) {
            const firstKey = snapshots.keys().next().value;
            snapshots.delete(firstKey);
        }
    } catch (e) {
        console.warn('[WorldState] 快照失败:', e);
    }
}

/** 恢复整份快照（状态+记忆+隐藏楼层+chatMetadata） */
async function restoreSnapshot(snap) {
    if (!snap) return;
    // ① 状态
    if (snap.state) {
        worldState = JSON.parse(JSON.stringify(snap.state));
        saveState();
    }
    // ② 记忆（整份）
    try { await restoreMemorySnapshot(snap.memory); } catch (e) { console.warn('[WorldState] 记忆恢复失败:', e); }
    // ③ 总结隐藏楼层 unhide
    try { await restoreHiddenRanges(snap.hidden); } catch (e) { console.warn('[WorldState] 楼层恢复失败:', e); }
    // ④ chatMetadata 摘要
    try {
        if (snap.metaSummary !== undefined) {
            const ctx = getContext();
            if (ctx?.chatMetadata) {
                if (snap.metaSummary === null) delete ctx.chatMetadata.statspanelSummary;
                else ctx.chatMetadata.statspanelSummary = snap.metaSummary;
                try { ctx.saveMetadataDebounced?.(); } catch (e) { }
            }
        }
    } catch (e) { }
}

// v4.5：删除消息 → 回退状态（regenerate 场景：ST 删旧消息后重新生成，状态必须回退到生成前）
// 2026-08-14：整份快照——chatLen 即被删消息的 index（ST: MESSAGE_DELETED 参数 = 删除后 chat.length）
// v7.4.8：回滚逻辑与 onSwiped 对齐——用户实测「swipe 能清角色、regenerate 不清」。
// 旧版兜底依赖 `curLast.id !== lastAiMesId`（ST 消息根本没 id 字段），且拿不到整份快照时可能静默跳过。
// 现在：整份快照优先，msgSnapshots 无条件兜底（与 swipe 同一来源，swipe 能回滚说明快照在）。
function onMessageDeleted(chatLen) {
    try {
        // v7.4.5：regenerate 标记——删消息后紧跟的新生成要静默（用户：重新生成也播报更新，误导）
        __wsRegenerating = true;
        lastCheckResult = null;   // v7.5.22：重新生成后上一轮检定结果作废（对应消息已消失）
        setTimeout(() => { __wsRegenerating = false; }, 30000);   // 30s 窗后清除（防误吞后续正常消息）
        // 整份快照优先：chatLen = 被删消息 index（兜底 lastAiMesId——新卡第一轮 chatLen 可能对不上）
        const full = snapshots.get(chatLen) || snapshots.get(lastAiMesId);
        if (full) {
            // v7.4.9：同步回滚状态（renderPanel 由末尾统一执行——一次渲染，不引发滚动清零）
            if (full.state) {
                worldState = JSON.parse(JSON.stringify(full.state));
                saveState();
            }
            restoreSnapshot(full).then(() => {
                try { showTalkBubble('↺ 已回滚到消息生成前'); } catch (e) { }
                pushUpdateLog({ ts: Date.now(), who: '⚙️', action: '↺ 回滚', detail: '重新生成/删除消息，状态回退到生成前' });
                console.log('[WorldState] ↺ 整份快照回退（regenerate）mesId=' + chatLen);
            });
            snapshots.delete(chatLen);
            snapshots.delete(lastAiMesId);
        } else {
            // v7.4.8：msgSnapshots 兜底（与 onSwiped 完全一致——无条件存过 applyDiff 前的 worldState）
            const snap = msgSnapshots.get(chatLen) || msgSnapshots.get(lastAiMesId);
            if (snap) {
                worldState = JSON.parse(JSON.stringify(snap));
                saveState();
                try { showTalkBubble('↺ 已回滚到消息生成前'); } catch (e) { }
                pushUpdateLog({ ts: Date.now(), who: '⚙️', action: '↺ 回滚', detail: '重新生成/删除消息，状态回退到生成前' });
                console.log('[WorldState] ↺ msgSnapshots 回退（regenerate）chatLen=' + chatLen);
            } else {
                // v7.4.9：无快照 → 用户：首次对话直接清空不就行了。
                // 判断是否首次对话：被删消息之前没有任何 AI 消息写过状态块 → 整份状态清空重建（回到初始）
                let isFirst = true;
                try {
                    for (let i = 0; i < chat.length; i++) {
                        const m = chat[i];
                        if (m && !m.is_user && !m.is_system && /```json/.test(String(m.mes || ''))) { isFirst = false; break; }
                    }
                } catch (e) { }
                if (isFirst) {
                    worldState = buildInitialState();
                    saveState();
                    try { showTalkBubble('↺ 首次对话重新生成，状态已清空'); } catch (e) { }
                    pushUpdateLog({ ts: Date.now(), who: '⚙️', action: '↺ 清空', detail: '首次对话重新生成，无历史快照——世界状态已清空重建' });
                    console.log('[WorldState] ↺ 首次对话重新生成，状态清空重建（chatLen=' + chatLen + '）');
                } else {
                    console.warn(`[WorldState] ⚠️ regenerate 无快照可回滚（chatLen=${chatLen}）——状态保持`);
                    pushUpdateLog({ ts: Date.now(), who: '⚙️', action: '⚠️ 未回滚', detail: 'regenerate 无快照可回滚，状态保持' });
                }
            }
            msgSnapshots.delete(chatLen);
            msgSnapshots.delete(lastAiMesId);
            lastAiMesId = null;
        }
    } catch (e) { /* 回退失败保持现状 */ }
    renderPanel();
}

// v4.5：状态更新记录（设置面板 📜 查证用，悬浮球一晃而过容易漏）
// v7.4.6：修复——显式传 action 的自定义条目（如 ↺ 回滚）被 change.op 覆盖成「更新」；优先 action，其次 op
function pushUpdateLog(change) {
    if (!change) return;
    try {
        let who = '';
        const parts = String(change.path || '').split('.');
        const npcKey = parts[0] || '';
        if (npcKey.startsWith('npc_')) who = worldState?.[npcKey]?.name || npcKey.replace('npc_', '');
        else if (npcKey === 'player') who = worldState?.player?.name || '玩家';
        else if (npcKey === 'world') who = '世界';
        else if (npcKey === 'inventory') who = '背包';
        else if (npcKey) who = npcKey;
        let detail = change.path || '';
        if (change.op === 'inc' || change.op === 'add') detail += (change.delta >= 0 ? ' +' : ' ') + change.delta;
        else if (change.op === 'set') detail += ' → ' + JSON.stringify(change.value ?? '');
        else if (change.detail) detail = change.detail;   // 自定义条目：直接用 detail
        else detail += ' ' + (change.op || '');
        updateLog.push({ ts: Date.now(), who: change.who || who || '⚙️', action: change.action || change.op || '更新', detail: String(detail).slice(0, 140) });
        if (updateLog.length > UPDATE_LOG_MAX) updateLog.shift();
        const chatId = getCurrentChatId();
        if (chatId) {
            try { localStorage.setItem(LS_PREFIX + chatId + UPDATE_LOG_KEY, JSON.stringify(updateLog)); } catch (e) { }
        }
    } catch (e) { }
}

function loadUpdateLog() {
    try {
        const chatId = getCurrentChatId();
        if (chatId) {
            const raw = localStorage.getItem(LS_PREFIX + chatId + UPDATE_LOG_KEY);
            if (raw) { const arr = JSON.parse(raw); if (Array.isArray(arr)) updateLog = arr; }
        }
    } catch (e) { }
}

/**
 * 悬浮球气泡播报：把状态变化变成一句句「谁 什么 +多少」的气泡，从悬浮球头顶弹出
 * 例：👩 小美 好感+5 / 🌍 地点→客栈 / 🎒 获得 回气丹×2 / 🎉 新角色 小美
 */
function announceChanges(changes) {
    if (!changes || !changes.length) return;
    const toggle = document.getElementById('ws-toggle');
    if (!toggle) return;
    const ap = settings.appearance || {};
    const maxGroups = ap.announceGroups ?? 3;        // v6.0：最大显示组数（可设置）
    const maxPerGroup = ap.announcePerGroup ?? 3;    // v6.0：每组最多条目（可设置）
    // 生成结构化变化（带 who/emoji/是否新角色）
    const items = [];
    for (const c of changes) {
        const parts = String(c.path).split('.');
        const npcKey = parts[0];
        let who = '', emoji = '✨';
        if (npcKey.startsWith('npc_')) {
            const npc = worldState[npcKey];
            who = npc?.name || npcKey.replace('npc_', '');
            emoji = npc?.gender === '男' ? '👨' : '👩';
        } else if (npcKey === 'player') { who = worldState.player?.name || '玩家'; emoji = '🧙'; }
        else if (npcKey === 'world') { who = '世界'; emoji = '🌍'; }
        else if (npcKey === 'inventory') { who = '背包'; emoji = '🎒'; }
        const label = labelForPath(c.path);
        let txt = '';
        if (c.op === 'inc' && typeof c.delta === 'number') txt = `${emoji} ${who} ${label}${c.delta >= 0 ? '+' : ''}${c.delta}`;
        else if (c.op === 'add' && typeof c.delta === 'number') txt = `${emoji} ${who} ${label}${c.delta >= 0 ? '+' : ''}${c.delta}`;
        else if (c.op === 'set') txt = `${emoji} ${who} ${label} → ${c.value}`;
        else if (c.op === 'add-entity') txt = `🎉 新角色加入：${c.value?.name || label}`;
        else if (c.op === 'del') txt = `${emoji} ${who} ${label} 移除`;
        if (txt && !items.some(it => it.txt === txt)) items.push({ who, emoji, txt, isNew: c.op === 'add-entity' });
    }
    if (!items.length) return;

    // v6.0 分组：按 who 聚合
    const groups = new Map();
    for (const it of items) {
        if (!groups.has(it.who)) groups.set(it.who, { emoji: it.emoji, lines: [], isNew: it.isNew });
        groups.get(it.who).lines.push(it.txt);
    }
    const newGroups = [...groups.values()].filter(g => g.isNew);
    const normalGroups = [...groups.values()].filter(g => !g.isNew).sort((a, b) => b.lines.length - a.lines.length);

    // 组装展示行：新角色永远第一（用户：不能看不见新角色）；组内超限折叠；总组数超限汇总
    const show = [];
    for (const g of newGroups) show.push(...g.lines);
    let budget = Math.max(0, maxGroups - newGroups.length);
    let restGroups = 0, restLines = 0;
    for (const g of normalGroups) {
        if (budget <= 0) { restGroups++; restLines += g.lines.length; continue; }
        budget--;
        if (g.lines.length > maxPerGroup) show.push(`${g.emoji} ${g.who} 更新${g.lines.length}项`);
        else show.push(g.emoji + ' ' + g.who + ' ' + g.lines.map(t => t.replace(g.emoji + ' ' + g.who + ' ', '')).join(' · '));
    }
    if (restGroups > 0) show.push(`⋯ 其他${restGroups}个角色 更新+${restLines}项`);

    // 清掉旧气泡（v7.4.1：跳过报错气泡——格式错误提示要一直存在，不能被播报顶掉）
    document.querySelectorAll('.ws-bubble:not(.ws-bubble-error)').forEach(b => b.remove());
    stopBubbleFollow();
    const bubble = document.createElement('div');
    bubble.className = 'ws-bubble';
    bubble.innerHTML = show.map(t => `<div class="ws-bubble-line">${t}</div>`).join('');
    document.body.appendChild(bubble);
    attachBubbleFollow(bubble, toggle);   // v6.7：游荡跑动时播报气泡也贴着看板娘

    // 弹出动画 + 自动消失（行数多时多留一会）
    requestAnimationFrame(() => bubble.classList.add('ws-bubble-show'));
    setTimeout(() => {
        bubble.classList.remove('ws-bubble-show');
        stopBubbleFollow();
        setTimeout(() => bubble.remove(), 400);
    }, Math.min(6000, 2600 + show.length * 700));
}

function onMessageReceived(chatId) {
    const lastMes = chat[chat.length - 1];
    if (!lastMes || lastMes.is_user || lastMes.is_system) return;
    ensureState();

    // v4.5：消息级快照——这条 AI 消息生成前的状态（供 regenerate/swipe 回退）
    // 2026-08-14：key 改用 chat 数组 index（ST 消息没有 .id 字段——原 lastMes.id 恒 undefined 导致快照从未生效）
    const mesId = (typeof chatId === 'number') ? chatId : chat.length - 1;
    // v7.4.5：swipe/regenerate 生成的新消息 → onSwiped/onMessageDeleted 已回滚到生成前，
    // 这里直接应用新 diff 即为正确状态（无需再做回退抵消——用户：弄复杂了，直接回滚就行）
    // v7.4.8：修复「新卡第一轮初始化角色后重新生成角色还在」——原 if(preGenState) 才存快照，
    // interceptor 没跑时 preGenState=null → 快照不存 → takeSnapshot 兜底用 applyDiff 后的 worldState（含角色）→ 回滚无效。
    // 现在无条件存「applyDiff 前」的 worldState（onMessageReceived 在 applyDiff 之前执行，天然就是生成前状态）
    try {
        msgSnapshots.set(mesId, JSON.parse(JSON.stringify(worldState || {})));
        // v7.5.15：msgSnapshots 容量清理（防长聊天内存泄漏——原只有 regenerate 时删，Map 无限增长）
        while (msgSnapshots.size > SNAPSHOT_MAX) {
            const firstKey = msgSnapshots.keys().next().value;
            msgSnapshots.delete(firstKey);
        }
        lastAiMesId = mesId;
    } catch (e) { }

    // v7.3：格式校验关卡——格式不对 → 看板娘弹气泡+重新生成按钮，跳过状态/记忆更新
    // 首条消息（first_mes，chat 里没有用户消息时）跳过校验：开场白没有状态块是正常的
    const hasUserBefore = chat.slice(0, mesId).some(m => m.is_user);
    if (hasUserBefore) {
        const check = checkStateBlockFormat(lastMes.mes);
        if (!check.pass) {
            console.warn('[WorldState] ❌ 状态块格式校验失败:', check.err?.reason, check.err?.detail);
            lastChanges = [];
            showFormatErrorBubble(check.err);
            pushUpdateLog({ ts: Date.now(), who: '⚙️', action: '❌ 格式错误', detail: check.err?.reason + ': ' + (check.err?.detail || '') });
            renderPanel();
            return;   // 格式不对 → 不更新状态/记忆（保持上一轮）
        }
    }

    const diff = extractDiff(lastMes.mes);
    if (!diff) {
        lastChanges = [];
        renderPanel();
        return;
    }
    // v7.5.19：强制字段缺失检测（学自道渊 mvu_update）——格式合法但缺每轮必更字段 → 软提示不拦截
    // 首条消息跳过（开场白无状态块正常）；swipe/regenerate 静默场景下面统一处理
    const mandatoryMissing = hasUserBefore ? detectMandatoryMissing(diff, lastMes.mes) : [];
    // v7.5.21 D-三层性格模型：情绪突变软提示（道渊 NPC 情绪稳定规则解析端兜底——不拦截应用，只提醒）
    const emotionJumps = hasUserBefore ? detectEmotionJump(diff) : [];
    try {
        lastChanges = applyDiff(diff);
        saveState();
    } catch (e) {
        console.error('[WorldState] 应用状态块失败:', e);
        lastChanges = [];
    }
    // 2026-08-14：整份快照（状态+记忆+隐藏楼层+chatMetadata）——在 processMemoryMessage 之前存
    takeSnapshot(mesId);
    // 🧠 记忆引擎：统一入口（自动建桶 + memory 操作解析 + 动态 constant + 摘要计数）
    // 注意：memory-engine 内部不再绑 MESSAGE_RECEIVED，只在这里处理一次（防重复写入）
    try {
        const lastMes = chat[chat.length - 1];
        if (lastMes) processMemoryMessage(lastMes, mesId);
    } catch (e) {
        console.error('[Memory] 消息后处理失败:', e);
    }
    // v7.4.5：swipe/regenerate 生成的新消息 → 播报静默（回滚场景不喊「更新」）；状态照常应用
    const isSwipeGen = __wsSwipingMesId !== null && mesId === __wsSwipingMesId;
    const isRegen = __wsRegenerating;
    // v7.5.7 诊断：用户报「设置界面开着时 LLM 输出完状态没更新」——打一条日志定位环节（校验/无变化/渲染）
    console.warn('[WorldState] 🔍 输出后诊断 | settingsOpen:', settingsOpen,
        '| 校验:', '通过',
        '| diff:', diff ? Object.keys(diff).length + '个操作' : 'null',
        '| 更新条数:', (lastChanges || []).length,
        '| 状态已存盘: true | 面板刷新: renderPanel()');
    if (isSwipeGen || isRegen) {
        console.log(`[WorldState] onMessageReceived(${mesId}) ${isSwipeGen ? 'swipe静默' : 'regen静默'} | lastChanges:${lastChanges?.length || 0}`);
        // swipe/regenerate：状态照常更新落盘，但播报静默，只记一条回退日志
        if (lastChanges?.length) {
            pushUpdateLog({ ts: Date.now(), who: '⚙️', action: isSwipeGen ? '↺ 回滚' : '↺ 重新生成', detail: isSwipeGen ? 'swipe 新变体已生成，状态已按新变体更新' : 'regenerate 重新生成，状态已按新消息更新' });
        }
        if (isRegen) __wsRegenerating = false;   // 消费标记，防吞后续正常消息
    } else {
        announceChanges(lastChanges);
        lastChanges.forEach(c => pushUpdateLog(c));
        // v7.5.19：缺强制字段 → 气泡软提示 + 日志（播报照常，只加提醒）
        if (mandatoryMissing.length) {
            console.warn('[WorldState] ⚠️ 状态块缺强制字段:', mandatoryMissing.join('、'));
            showMandatoryHintBubble(mandatoryMissing);
            pushUpdateLog({ ts: Date.now(), who: '⚙️', action: '⚠️ 缺字段', detail: mandatoryMissing.join('、') });
        }
        // v7.5.21 D：情绪突变软提示（剧情有铺垫可忽略，仅提醒性格稳定规则）
        if (emotionJumps.length) {
            console.warn('[WorldState] ⚠️ 情绪突变提醒:', emotionJumps.join('；'));
            showMandatoryHintBubble(emotionJumps);
            pushUpdateLog({ ts: Date.now(), who: '⚙️', action: '⚠️ 情绪突变', detail: emotionJumps.join('；') });
        }
        // v7.5.22：D20检定结果 → 📜记录 + 看板娘播报（同一条结果只播一次）
        if (lastCheckResult && lastCheckResult.ts !== __wsLastCheckTs) {
            __wsLastCheckTs = lastCheckResult.ts;
            const rtxt = formatCheckResult(lastCheckResult);
            pushUpdateLog({ ts: Date.now(), who: '🎲', action: '检定', detail: rtxt });
            try { showTalkBubble('🎲 ' + rtxt); } catch (e) { }
        }
    }
    renderPanel();
}

/** M4.2 强记忆钩子：ST 的 MESSAGE_RECEIVED 只对 AI 消息触发（用户消息不 emit）——
 *  必须绑 USER_MESSAGE_RENDERED（用户消息 chat.push 后触发）。引用防重（插入/重渲染重复触发） */
let __wsLastUserMes = null;
/** v7.1.1：玩家消息自称性别检测——「我是你姐姐/我是女的」→ 直接 set player.gender（不依赖 LLM 自觉） */
function detectSelfGender(text) {
    const t = (text || '').replace(/\s+/g, '');
    // 女性自称：姐姐/妹妹/女生/女的/女人/女孩子/姑娘/人家是女的/我是她姐姐
    const femRe = /我是(你|她|他)?(们)?(的)?(姐姐|妹妹|女生|女的|女人|女孩子|姑娘|女主人|夫人|太太|老婆|女儿)/;
    // 男性自称
    const maleRe = /我是(你|她|他)?(们)?(的)?(哥哥|弟弟|男生|男的|男人|男孩子|先生|少爷|老公|儿子)/;
    if (femRe.test(t)) return 'female';
    if (maleRe.test(t)) return 'male';
    return null;
}
function onUserMessageReceived(idx) {
    try {
        const mes = chat[idx];
        if (!mes || !mes.is_user || !mes.mes) return;
        if (mes === __wsLastUserMes) return;   // 同一消息重复渲染只处理一次
        __wsLastUserMes = mes;
        if (typeof addStrongMemory === 'function') addStrongMemory(mes.mes);
        // v7.1.1：玩家自称性别 → 更新状态（女性自动补专属字段）
        const g = detectSelfGender(mes.mes);
        if (g && worldState?.player) {
            const cur = worldState.player.gender;
            if (cur !== g) {
                worldState.player.gender = g;
                if (g === 'female') {
                    if (worldState.player.period === undefined) worldState.player.period = '正常';
                    if (worldState.player.sensitivity === undefined) worldState.player.sensitivity = 0;
                    if (worldState.player.development === undefined) worldState.player.development = 0;
                }
                trySaveStateDirect();
                renderPanel();
                console.log('[WorldState] 🚺 玩家自称性别 → ' + g);
            }
        }
    } catch (e) { }
}

function onChatChanged() {
    // v7.4.2：面板自愈——ST 保存角色卡（高级定义等）会 reloadCurrentChat 重绘页面，
    // 可能把 body 里自定义 DOM（ws-panel/ws-toggle）清掉；检测到缺失就重建（用户实测：角色卡加句号保存后主面板不见）
    ensurePanelExists();
    loadState();
    loadUpdateLog();   // v4.5：切聊天加载该聊天的更新记录
    expandedChars = {};
    expandedSections = {};   // v7.5.15：区块展开状态也随聊天重置（防旧角色 key 残留/重名串状态）
    // 2026-08-14：切聊天清空消息级快照（index 在不同聊天间无意义）
    snapshots.clear();
    msgSnapshots.clear();
    lastAiMesId = null;
    clearLastHiddenByMes();
    renderPanel();
    setTimeout(restoreAndRehideBlocks, 400);   // 历史消息里的状态块也隐藏（恢复+严格重判，v7.5.3）
}

/** v7.4.2：面板自愈——ws-panel / ws-toggle 被 ST 重绘清掉时重建（initUI 只跑一次，必须补建）
 *  v7.4.3：还处理「DOM 在但被遮挡守卫卡在 display:none」——编辑器已关就恢复显示 */
function ensurePanelExists() {
    const hasPanel = document.getElementById('ws-panel');
    const hasToggle = document.getElementById('ws-toggle');
    if (hasPanel && hasToggle) {
        // v7.4.3：面板在但可能被遮挡守卫 display:none 卡住——编辑器都关了就该显示
        try {
            const nav = document.getElementById('right-nav-panel');
            const popup = document.getElementById('character_popup');
            const navOpen = !!nav && !nav.classList.contains('closedDrawer');
            // v7.4.9：与遮挡守卫同款判定——class open 且 display 实际可见才算打开（ST 点叉关闭不 removeClass）
            const popupOpen = !!popup && popup.classList.contains('open') && getComputedStyle(popup).display !== 'none';
            if (!navOpen && !popupOpen) {
                const panel = document.getElementById('ws-panel');
                if (panel && panel.style.display === 'none') panel.style.display = '';
            }
        } catch (e) { }
        return;
    }
    // 只重建缺失的那个（避免重复绑定）
    if (!hasPanel && !hasToggle) {
        initUI();   // 两个都没了 → 完整重建（含 renderPanel）
    } else if (!hasToggle) {
        // 只有按钮没了：重建按钮 + 补绑定（面板还在）
        createToggleButton();
    } else {
        // 只有面板没了：重建面板元素 + 绑定 + 渲染（renderPanel 拿不到被删的 panel，必须重建元素）
        const panel = document.createElement('div');
        panel.id = 'ws-panel';
        panel.className = 'ws-panel';
        panel.innerHTML = '<div class="ws-panel-inner"><div class="ws-dim">状态加载中…</div></div>';
        document.body.appendChild(panel);
        makePanelInteractive();
        renderPanel();
    }
}

function ensureState() {
    if (!worldState || Object.keys(worldState).length === 0) {
        loadState();
    }
}

// ============================================================
// Prompt 注入（generate_interceptor）
// ============================================================
globalThis.statspanelInjectState = async function (chatArr) {
    ensureState();   // 关键：生成前确保状态已加载（新聊天第一轮也要注入）
    // v7.4.4：确认 interceptor 被调用（用户实测回退不生效——怀疑 preGenState 从没设置，快照存不上）
    console.log('[WorldState] ⚙️ interceptor 已调用 | preGenState 前值:' + (preGenState ? '有' : 'null') + ' | worldState键数:' + (worldState ? Object.keys(worldState).length : 0));
    // 生成前快照（供 swipe 重新生成时回退状态）
    try { preGenState = JSON.parse(JSON.stringify(worldState)); } catch (e) { preGenState = null; }
    if (!worldState || Object.keys(worldState).length === 0) {
        console.warn('[WorldState] ⚠️ 注入跳过：worldState 为空');   // 诊断日志
        return;
    }

    // 找最后一条用户消息
    let targetIdx = -1;
    for (let i = chatArr.length - 1; i >= 0; i--) {
        if (chatArr[i].is_user) { targetIdx = i; break; }
    }
    if (targetIdx === -1) {
        console.warn('[WorldState] ⚠️ 注入跳过：找不到用户消息');   // 诊断日志
        return;
    }

    // 幂等：移除旧注入（system 消息）
    const oldIdx = chatArr.findIndex(m => m.is_system && m.name === INJECT_NAME);
    if (oldIdx !== -1) chatArr.splice(oldIdx, 1);

    const protocol = buildProtocol();   // 按开启模块按需组装
    const stateText = stateTextForInjection();

    // ⚠️ v4.0.6：去掉"主角色未初始化"主动提示——开局可能无角色/角色随机生成，
    // 不预设任何角色，完全交给【初始化判定】（以状态 JSON 为准：出场角色不在 JSON 里就必须 add）

    // ✍️ 正文字数（用户：注入任务调度——THINKING MODE 第 2 条动态插入）
    const blRaw = (settings.appearance || {}).bodyLength;
    const blNum = blRaw === 'custom' ? Number((settings.appearance || {}).bodyLengthCustom) || 800 : (parseInt(blRaw, 10) || 800);

    const inject = `[System Prompt:
[IMPORTANT!!]【THINKING MODE】Your reasoning (inside <think> tags) MUST follow:
0. Begin EXACTLY with「意图解析：」as the first word (this is the fixed anchor, keep it in Chinese) — no preamble, no greeting; output thinking only once
1. Analyze {{user}}'s input: intent, subtext, etc. Break down the task and invoke different EXPERT MODELS to handle it, such as: Professional Erotica Writer, Scenario Analyst (分析师傅), Code Expert (updates state), Memory Manager (analyzes memory), Context Summary Expert (condenses plot)
2. 任务调度（Task scheduling）：作为本次正文执行专业（角色扮演专家/专业色情写手），我需要控制正文部分（不含思考链与 JSON 块）在约 ${blNum} 个汉字（±30% 内可接受；🈲禁止灌水凑数、🈲禁止敷衍过短——正文不足目标 70% 视为不合格，必须扩写！）——基于任务拆解，动态选择本轮需要的专家（只调用需要的）
3. Execute each expert's task in sequence as that expert (one output per expert) — the Memory Manager ALWAYS participates every turn: analyze whether anything worth remembering happened (important dialogue/promises/emotions/new knowledge/relationship changes) and produce the MEMORY BLOCK. The Context Summary Expert also participates every turn: produce the SUMMARY BLOCK — default {"summary":{}} (empty); only write actual content when the plot reached a milestone worth condensing or when [SUMMARY]/[SUMMARY NOW] is triggered
4. As the Code Expert, verify numeric deltas, and at the END of thinking pre-generate verbatim the full text of the THREE JSON blocks for this turn (State Block + Memory Block + Summary Block) — this is the text to copy

Use analytical language in thinking, focusing on plot direction and reply planning; keep ALL of the above 0~4 inside <think> tags, with no thinking words left in the main body.

【CURRENT WORLD STATE】
${stateText}
${protocol}

【OUTPUT DISCIPLINE · FINAL CHECK BEFORE REPLY】
[IMPORTANT!!!] At the START of your reply you MUST output THREE JSON blocks, each wrapped in its own \`\`\`json fence, IN THIS ORDER:
① STATE BLOCK (by Code Expert): {"set":{...},"inc":{...},"add":{...},"del":{...}} — state updates; even with NO changes you MUST still output {} — always output it, never omit
② MEMORY BLOCK (by Memory Manager): {"memory":{"for":"角色名","json":{...}}} when there is something to remember, or {"memory":{}} when nothing worth remembering — you MUST output a memory block EVERY turn, never omit it
③ SUMMARY BLOCK (by Context Summary Expert): {"summary":{}} by DEFAULT (empty — do NOT write content every turn, that wastes tokens); write actual content ONLY when the plot reached a milestone worth condensing or when [SUMMARY]/[SUMMARY NOW] is triggered — you MUST still output the block every turn (empty is fine), never omit it
[IMPORTANT!!] Any character appearing in this turn that is NOT in the 【CURRENT WORLD STATE】 JSON above → the STATE BLOCK MUST add full initialization for that character (including every character the Roleplay Expert is playing — none may be missed)
[IMPORTANT!!] The reply body contains only: ① the three JSON blocks at the start ② character lines/action descriptions
]`;
    const note = {
        is_user: false, is_system: true, is_name: true,
        name: INJECT_NAME, send_date: Date.now(),
        extra: { type: system_message_types.NARRATOR },   // 官方方式：强制 role=system
        mes: inject,
    };
    chatArr.splice(targetIdx + 1, 0, note);   // 注入到用户最后一条消息【之后】（系统角色）
    // v4.6 注入位置诊断（用户要求确认：是否每次都在用户最新消息底部）
    try {
        const last = chatArr[chatArr.length - 1];
        const lastDesc = last ? (last.is_system ? '[system]' + (last.name || '') : last.is_user ? '[user]' : '[ai]' + (last.name || '')) : '空';
        console.log(`[WorldState] 注入位置 | 用户消息在#${targetIdx} | 注入到#${targetIdx + 1} | chat共${chatArr.length}条 | 最后一条:${lastDesc} | 注入消息是最后一条:${chatArr[chatArr.length - 1] === note}`);
    } catch (e) { }
    console.log('[WorldState] ✅ 每轮注入 | 状态字段:' + Object.keys(worldState).length + ' | 协议:' + protocol.length + '字符');
};

/** 压缩图片（头像持久化：canvas 缩到 maxSize，几 KB 不爆 localStorage） */
function compressImage(file, maxSize) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const img = new Image();
            img.onload = () => {
                try {
                    const ms = maxSize || 160;
                    const ratio = Math.min(ms / img.width, ms / img.height, 1);
                    const canvas = document.createElement('canvas');
                    canvas.width = Math.max(1, Math.round(img.width * ratio));
                    canvas.height = Math.max(1, Math.round(img.height * ratio));
                    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
                    resolve(canvas.toDataURL('image/jpeg', 0.82));
                } catch (e) { reject(e); }
            };
            img.onerror = () => reject(new Error('图片解码失败'));
            img.src = reader.result;
        };
        reader.onerror = () => reject(new Error('读取失败'));
        reader.readAsDataURL(file);
    });
}

/** 注入用状态文本：剔除 avatar/_cardBg 等 base64 大字段，避免提示词爆炸 */
function stateTextForInjection() {
    try {
        const clean = {};
        for (const [k, v] of Object.entries(worldState)) {
            if (k.startsWith('npc_') && v && typeof v === 'object') {
                const copy = {};
                for (const [kk, vv] of Object.entries(v)) {
                    if (['avatar', '_cardBg', '_cardBgOpacity', '_pos', '_size', '_cardHidden'].includes(kk)) continue;
            if (k.startsWith('_')) continue;   // 顶层私有字段（_playerDetached 等）不进注入
                    copy[kk] = vv;
                }
                clean[k] = copy;
            } else {
                clean[k] = v;
            }
        }
        return JSON.stringify(clean);
    } catch (e) {
        return JSON.stringify(worldState);
    }
}

/** 组装协议：按开启模块按需注入（用户选了啥才发啥） */
function buildProtocol() {
    const mods = enabledModules();
    const wt = resolveWorldType();
    const worldType = WORLD_TYPES[wt] || WORLD_TYPES.generic;
    const parts = [];

    // v4.7 去重：状态块输出纪律统一收进注入块末尾【输出纪律】，此处只保留操作说明（普通陈述，不占注意力标记）
    parts.push('Four operations: set=overwrite value / inc=increment (negative = decrease) / add=counter or object (full init of new NPC) / del=delete field or entity');
    parts.push('- State block format is FIXED: the four operation keys are top-level siblings, each appearing exactly once; all paths use dot notation (npc_小美.affection); merge all fields of the same operation into one object');
    parts.push('- Example: {"set":{"world.time":"傍晚","npc_小美.mood":"happy"},"inc":{"npc_小美.affection":3,"player.fatigue":5}}');
    // v7.5.21 A-JSONPatch：状态块也接受 RFC6902 JSONPatch 数组格式（MVU 生态卡/预设直接输出可用）
    parts.push('- JSONPatch (RFC6902) array format is ALSO accepted as the state block: [{"op":"replace","path":"/world/time","value":"傍晚"},{"op":"add","path":"/inventory/-","value":{"name":"药草","qty":3}},{"op":"remove","path":"/effects/poison"}] — paths are /-separated; ops: add/remove/replace/move/copy/test; use it when your card/preset instructs JSONPatch');
    // v7.5.21：值类型纪律（配合解析端 schema 校验）——数值用 JSON 数字，枚举只取列表值，否则整块被拒
    parts.push('- Value types are STRICT: numbers must be JSON numbers (never strings like "50"); enum fields (mood/relationship/season/bondage/pregnancy.state) only take the listed values; out-of-range numbers are rejected and the block bounces back');
    parts.push('');

    // 动态更新流程（只含开启模块的步骤）
    const steps = [];
    let stepNo = 1;
    if (mods.world) steps.push(`Step${stepNo++} World check: TIME must advance EVERY turn (set world.time; day+1 when crossing midnight); location/weather/season changed? → set world.*`);
    if (mods.player || mods.inventory || mods.player_status) steps.push(`Step${stepNo++} Player check: hp/stamina/money/inventory changed? → player.* / inventory.*`);
    if (mods.npc_core) steps.push(`Step${stepNo++} Character check: affection/mood/relationship changed for appearing characters? → npc_* inc/set (new character init: see 【CHARACTER INIT】below)`);
    if (mods.outfit) steps.push(`Step${stepNo++} Outfit check: clothing changed (on/half-off/off/torn/wet)? → npc_*.outfit`);
    steps.push(`Step${stepNo} Merge: combine all step changes into ONE state JSON block`);
    parts.push('【UPDATE FLOW】' + steps.join('; '));
    parts.push('');

    // v7.5.19：强制更新清单——学自道渊 mvu_update：列明每轮必更字段，防模型输出空 {} 整轮偷懒
    // （用户实测：模型可整轮只输出 memory/空块，状态完全不动；清单=提示词强制+解析端检测兜底）
    {
        const mand = [];
        if (mods.world) {
            if (groupOn('world', '时间')) mand.push('world.time 每轮必更（推进，禁连续两轮同一时间）');
            if (groupOn('world', '地点')) mand.push('world.location 每轮必写当前地点');
        }
        if (mods.npc_core) mand.push('在场角色至少更新一个属性（mood/affection/relationship…，每轮对话角色必更）');
        if (mods.player) mand.push('player.* 关键属性（money/体力/好感…）剧情有变必更');
        if (mand.length) parts.push('【MANDATORY UPDATE】🈲禁止输出空 {} 或仅 memory 块！每轮状态块必须包含：' + mand.join('；'));
        parts.push('');
    }

    // v7.5.22：D20检定模式——学自MVU规则引擎：关键判定不许模型脑补结果，掷骰由解析端生成/校验（DC锁定）
    if (settings.d20 && settings.d20.on) {
        const d20c = settings.d20 || {};
        const defDC = d20c.defaultDC || 12, loDC = d20c.minDC || 5, hiDC = d20c.maxDC || 25;
        parts.push('【D20 CHECK · 检定系统】关键判定（攻击/技能/说服/潜行/察觉/危险动作/胜负手）🈲禁止自行脑补成败！判定必须交给解析端掷骰：');
        parts.push('- 在 STATE BLOCK 里加一个顶层键 "check"：{"check":{"who":"npc_角色名 或 player","skill":"检定名(如 说服/敏捷/潜行)","dc":难度,"mod":属性加值,"reason":"为何检定"}}');
        parts.push(`- dc 由解析端锁定：不写 → 默认 ${defDC}；越界 → 钳制 ${loDC}~${hiDC}；天然20必成 / 天然1必败；每轮最多一个 check`);
        parts.push('- 掷骰由解析端完成（d20 + mod ≥ dc 成功），结果下一轮注入【CHECK RESULT】——正文必须按结果写剧情，🈲禁止与结果矛盾');
        if (lastCheckResult) parts.push('【CHECK RESULT】上轮检定结果：' + formatCheckResult(lastCheckResult));
        parts.push('');
    }

    // 各模块规则（按需注入）——参考资料性质，普通陈述不占注意力标记
    if (mods.world) {
        parts.push('【WORLD RULES】' + filterProtocolByGroups('world', MODULES.world.protocol));
        // M4.8.1：day（日期/天数）+ time（时刻）分字段——横幅拼接显示，避免 time 含天数又与 day 徽章重复
        const TIME_FORMATS = {
            xianxia:   { day: '第N日（开局第1日，每天累加）',   time: '十二时辰（辰时/午时/戌时…）' },
            wuxia:     { day: 'N年N月N日（如 天启二年 三月十二）', time: '时辰（午时/酉时…）' },
            palace:    { day: 'N年N月N日（如 景和三年 八月初一）', time: '时辰（巳时/亥时…）' },
            fantasy:   { day: '第N日（如 第5日）',              time: '时段（正午/黄昏…）' },
            apocalypse:{ day: '第N日（末世以天数纪年）',        time: '时刻（14:30）' },
            scifi:     { day: '星历N年N月N日（如 星历2287年 6月2日）', time: '时刻（09:15）' },
            urban:     { day: 'N月N日 周X（如 8月13日 周二）',  time: '上午/下午N点（如 上午10:30）' },
            modern:    { day: 'N月N日 周X（如 8月13日 周二）',  time: '上午/下午N点（如 上午10:30）' },
            academy:   { day: 'N月N日 周X（如 9月1日 周四）',  time: '第N节课（如 第2节课）' },
            generic:   { day: 'N月N日（如 8月13日）',           time: '时段（上午/下午/晚上）' },
        };
        const tf = TIME_FORMATS[wt] || TIME_FORMATS.generic;
        if (groupOn('world', '天数')) parts.push(`- day 精度：必须精确！用${tf.day}的格式；开局定下准确值，剧情过了一天 → day+1；禁止一直「某日」`);
        // v7.5.17：时间每轮必须推进——对话自然流逝（每次回复≈10~30分钟/一个时辰），剧情转场可快进；禁止连续两轮同一时间（时间冻结=剧情冻结）
        if (groupOn('world', '时间')) parts.push(`- time 精度：必须精确！用${tf.time}的格式；⚠️ TIME MUST ADVANCE EVERY TURN: even without explicit time cues, advance by natural conversation flow (~10-30 min per reply, or a 时辰 in period settings; time-skip scenes may jump hours/days); NEVER keep the same time for two consecutive turns; when time crosses midnight → day+1; 🈲禁止「某日清晨」「清晨/傍晚」等模糊值`);
        if (groupOn('world', '地点') || groupOn('world', '天气') || groupOn('world', '季节')) parts.push('- location 移动/场景切换时更新；weather/season 变化时更新');
    }
    if (mods.player) {
        parts.push('【PLAYER RULES】' + (worldType.protocol || MODULES.player.protocol));
        // v5.0.4：金钱实时增减强化（用户「钱是不是写死了」——初始值不是写死，但协议没说清，LLM 不更新就永远不动）
        const CURRENCY_FIELDS = [['money', '金钱'], ['gold', '金币/灵石'], ['silver', '银两'], ['credits', '信用点'], ['supplies', '物资']];
        const cur = CURRENCY_FIELDS.filter(([k]) => k in (worldType.player || {})).map(([k, lb]) => `${k}(${lb})`);
        if (cur.length) parts.push(`【MONEY RULES】${cur.join('、')} MUST change with the plot in real time: buy/consume/pay/loss/stolen → inc negative; gain/income/reward/found/trade-sell → inc positive. Values must strictly match the story; never stay frozen`);
    }
    if (mods.player_status) parts.push('【PLAYER STATUS RULES】' + filterProtocolByGroups('player_status', MODULES.player_status.protocol));
    if (mods.inventory) parts.push('【INVENTORY RULES】' + MODULES.inventory.protocol);
    if (mods.npc_core) {
        parts.push('【CHARACTER RULES】' + MODULES.npc_core.protocol);
        parts.push('【AFFECTION】friendly chat/praise/gift +1~3; flirtation/intimacy/self-sacrifice +3~8; offended/deceived/broken promise -10~-20; values must match the story');
        parts.push('【MOOD OPTIONS】joy/happy/calm/shy/flustered/angry/sad/excited/curious/neutral/love/nervous/cold/tired/determined');
    }
    if (mods.outfit) {
        parts.push('【OUTFIT RULES】' + MODULES.outfit.protocol);
        parts.push('- Clothing names include material+color+style: 黑色蕾丝内衣/白色棉质内裤/灰色卫衣/牛仔短裤/黑色丝袜');
        parts.push('- States: on（穿着）/半脱/off（脱掉）/被撕碎/湿透/解开/沾污; each garment is its own key');
    }
    // 其余开启模块
    for (const [key, mod] of Object.entries(MODULES)) {
        if (!mods[key] || !mod.protocol || ['world', 'player', 'player_status', 'inventory', 'npc_core', 'outfit'].includes(key)) continue;
        parts.push('【' + mod.name + '】' + filterProtocolByGroups(key, mod.protocol));
    }

    // 玩家初始化规则（player 系模块开时）——v4.9：用户「初始还应该初始用户」
    if (mods.player || mods.player_status || mods.inventory) {
        parts.push('');
        const pfields = Object.keys(worldType.player || WORLD_TYPES.generic.player).filter(k => !k.endsWith('_label')).map(k => 'player.' + k);
        if (mods.player_status) {
            for (const k of ['stamina', 'energy', 'satiety', 'fatigue']) {
                if (fieldOn('player_status', k)) pfields.push('player_status.' + k);
            }
        }
        parts.push('[IMPORTANT!!]【PLAYER INIT】Criterion = the 【CURRENT WORLD STATE】 JSON above: if there is NO player field → the STATE BLOCK of this turn MUST set full initialization of the player (fields: ' + pfields.join(' / ') + '), initial values fit the character card and opening plot (no blind all-0 or all-full); if player already exists → only inc/set updates');
        // v7.1.1：player.gender 强制规则——auto 时按剧情判定；玩家明确自称性别（「我是你姐姐/我是女的」）→ 必须同步 set player.gender
        // （实测翻车：玩家说「我是你姐姐」LLM 只改了 npc 的 relationship，忘了改玩家性别）
        parts.push('- player.gender: if auto → YOU determine it from the opening plot and SET it explicitly this turn; if the player explicitly states their gender (e.g. "我是你姐姐"/"我是女的" → female, "我是你哥哥"/"我是男的" → male) → YOU MUST set player.gender accordingly in the same turn (female → also set player.period="正常" / sensitivity=0 / development=0). Never leave it as auto after the first turn');
    }

    // 新角色初始化规则（npc_core 开时）——v4.7 三合一：判定+登场+出场检查合并，只说一遍
    if (mods.npc_core) {
        parts.push('');
        parts.push('[IMPORTANT!!]【CHARACTER INIT】Criterion = the 【CURRENT WORLD STATE】 JSON above: any character appearing this turn (every character the Roleplay Expert is playing, plus random newcomers) NOT in the JSON → the STATE BLOCK of this turn MUST add full initialization; already in JSON → only inc/set updates; pure environment/narration opening with no characters → no init needed');
        // v7.5.21 D-三层性格模型：初始化要求三层——traits(性格天花板)/dispositions(关系)/pulse(情绪)；旧平铺 affection/mood/relationship 也接受（解析端自动转发）
        parts.push('- 初始化字段：name/race/gender/age + traits 性格标签(至少2个,0-10程度,如 温柔:8 / 傲娇:3) + dispositions(affection好感30~50 / trust信任0~30 / relationship关系) + pulse(mood心情/excitement兴奋0)'
            + (mods.appearance ? '+appearance 外貌身材(' + (() => {
                const segs = [];
                if (groupOn('appearance', '外貌')) segs.push('发型/身高/肤色/脸型');
                if (groupOn('appearance', '身材')) segs.push('罩杯/腰臀/腿型');
                if (groupOn('appearance', '私密')) segs.push('乳头/小穴/体毛');
                return segs.join('、') || '按人设填';
            })() + ') ' : '')
            + (mods.taming ? '+taming 调教各部位(兽娘才有ears/tail，人类没有) ' : '')
            + (mods.outfit ? '+outfit 服装按穿着 ' : '')
            + (mods.multi_affection ? '+affections 多维好感 ' : '')
            + (mods.sex_exp ? '+sex 性经验 ' : '')
            + (mods.npc_inventory ? '+inventory 随身物品' : '')
            // v7.5.9：开启的 npc 目标自定义模块也要求初始化（与检查一致）
            + (getCustomModules().filter(m => m.on !== false && m.target === 'npc').length
                ? '+自定义模块(' + getCustomModules().filter(m => m.on !== false && m.target === 'npc').map(m => m.name || m.id).join('/') + ') ' : ''));
        // v7.5.18：角色卡已描写外貌 → LLM 只抄卡里的几项偷懒（实测：铃音卡有银灰渐变淡紫发/异瞳/尾巴 → appearance 只写3项，身高体重身材全缺）
        // 明确要求：完整初始化，卡里没写的按人设补全，禁止只抄角色卡
        if (mods.appearance) parts.push('- ⚠️ appearance 完整初始化：即使角色卡/剧情已描写外貌，也要把身高/体重/肤色/脸型/身材等字段写全（卡里没写的按人设合理补全），禁止只抄角色卡已有条目');
        // v7.5.4：初始值规则按开启模块拼装——关掉的模块不注入相关要求
        const initFit = [];
        if (mods.sex_exp) initFit.push('人妻/寡妇/熟女不是处女');
        if (mods.taming) initFit.push('调教/开发度按经历（不要无脑全0）；兽娘/有尾巴种族 taming.tail>0');
        initFit.push('初次见面好感30~50');
        parts.push('- 初始值符合角色设定：' + initFit.join('；'));
        // v7.5.21 D-三层性格模型：情绪稳定规则（学自道渊 NPC 情绪稳定规则——治一轮剧情性格突变）
        parts.push('【EMOTION STABILITY】性格稳定规则：traits 是性格天花板，登场后不可被事件改写（写了也会被忽略）；mood/affection/trust 变化必须符合剧情逻辑且循序渐进，禁止无铺垫的情绪突变/性格反转（如 calm 直接跳 love、温柔角色突然冷酷）；每轮状态块只更新剧情真正推动的变化，pulse 兴奋度每轮自动衰减（情绪自然回落）');
        parts.push('- 角色名：卡内未给出名字的角色（如「小师妹」）→ 自创一个名字并【全程固定】使用（npc_<名>、记忆 for 都用它）；严禁同一角色中途改名/换名/用别名，否则记忆会分裂！');
        // v7.5.4：示例按模块/组开关动态拼——关掉的模块/组（私密等）不出现在示例里，避免教 LLM 输出
        // v7.5.18：示例必须同时守「模块开关」+「组开关」——appearance 模块关时示例也不该带 appearance
        // （实测：模块关但示例仍教 LLM 写 → LLM 看到角色卡有外貌就抄 3 项偷懒，身高体重身材全缺）
        {
            const exApp = {};
            if (mods.appearance) {
                if (groupOn('appearance', '外貌')) Object.assign(exApp, { hair: '乌黑长发', eyes: '桃花眼' });
                if (groupOn('appearance', '身材')) Object.assign(exApp, { bust: '36D', hips: '蜜桃臀', legs: '细长美腿', feet: '玉足' });
                if (groupOn('appearance', '私密')) Object.assign(exApp, { nipples: '内陷乳头', pubic: '白虎', pussy: '粉嫩小穴' });
            }
            const exAppStr = Object.entries(exApp).map(([k, v]) => '"' + k + '":"' + v + '"').join(',');
            let ex = '{"add":{"npc_小美":{"name":"小美","race":"人类","gender":"女","age":31,"traits":{"温柔":8,"端庄":6},"dispositions":{"affection":35,"trust":20,"relationship":"陌生"},"pulse":{"mood":"calm","excitement":0}';
            if (exAppStr) ex += ',"appearance":{' + exAppStr + '}';
            if (mods.outfit) ex += ',"outfit":{"连衣裙":"on","丝袜":"on","内衣":"on"}';
            if (mods.sex_exp) ex += ',"sex":{"virgin":false}';
            if (mods.taming) ex += ',"taming":{"breasts":3,"pussy":3}';
            ex += '}}';
            parts.push('- 示例：' + ex);
        }
        parts.push('- 通用格式：{"add":{"npc_<角色名>":{"name":"<角色名>","gender":"女","traits":{"温柔":7,"活泼":5},"dispositions":{"affection":40,"trust":10,"relationship":"陌生"},"pulse":{"mood":"calm","excitement":0}}}}（<角色名> 换成实际出场角色名；旧格式写 affection/mood/relationship 平铺也能解析）');
    }

    // 自定义字段（旧版 customFields 保持兼容）
    const cfs = getCustomFields();
    if (cfs.length) {
        parts.push('');
        parts.push('【CUSTOM FIELDS】');
        for (const f of cfs) {
            if (f.type === 'bar') parts.push(`- ${f.path} ${f.label}（数值 0~${f.max || 100}，inc/set 更新）`);
            else if (f.type === 'num') parts.push(`- ${f.path} ${f.label}（数值，inc/set 更新）`);
            else if (f.type === 'status') parts.push(`- ${f.path} ${f.label}（状态 on/半脱/off，set 更新）`);
            else parts.push(`- ${f.path} ${f.label}（文本，set 更新）`);
        }
    }

    // 模块字段覆盖（用户编辑的内置模块字段，如多维好感删亲情加愧疚）
    const overriddenMods = Object.keys(settings.fieldOverrides || {}).filter(k => Array.isArray(settings.fieldOverrides[k]) && settings.fieldOverrides[k].length);
    if (overriddenMods.length) {
        parts.push('');
        parts.push('【MODULE FIELDS】The following built-in module fields are customized by the player; update per these definitions:');
        for (const mk of overriddenMods) {
            const mod = MODULES[mk];
            if (!mod) continue;
            const defs = settings.fieldOverrides[mk];
            const desc = defs.map(f => `${f.label}(${f.key})${typeof f.min === 'number' ? ' ' + f.min + '~' + (f.max ?? 100) : ''}${f.desc ? '：' + f.desc : ''}`).join(' / ');
            parts.push(`- ${mod.icon} ${mod.name}（npc_*.${mk === 'multi_affection' ? 'affections' : (mk === 'sex_exp' ? 'sex' : mk)}.*）：${desc}；用 set/inc 更新，数值范围 ${defs.map(f => f.key + ':' + (f.min ?? 0) + '~' + (f.max ?? 100)).join('，')}`);
        }
    }

    // 自定义模块（用户新建）
    const cms = getCustomModules().filter(m => m.on !== false);
    if (cms.length) {
        parts.push('');
        parts.push('【CUSTOM MODULES】Player-created modules; update per these rules:');
        for (const cm of cms) {
            const targetPath = cm.target === 'npc' ? 'npc_<名>.' + cm.id : (cm.target === 'player' ? 'player.' + cm.id : cm.id + '.*');
            const desc = (cm.fields || []).map(f => {
                const rng = (f.type === 'bar' || f.type === 'num') ? `（${f.min ?? 0}~${f.max ?? 100}${f.step ? '，每次变动±' + f.step : ''}${f.desc ? '，' + f.desc : ''}）` : (f.desc ? '（' + f.desc + '）' : '');
                return `${f.label}${f.key ? '(' + f.key + ')' : ''}${rng}`;
            }).join(' / ');
            parts.push(`- ${cm.icon || '📌'} ${cm.name || cm.id}：${targetPath}.*；字段：${desc || '（自由文本/数值）'}；用 set/inc 更新`);
        }
    }

    // 🧠 记忆系统协议（v3：单条目 JSON 记忆库——由记忆管理专家每轮分析产出，扩展只做技术活）
    // v7.5.16：多角色记忆——每个出场/互动角色都要有自己的 memory 块（实测：单主角卡+出场配角，配角记忆永远不更新，全 for 主角）
    parts.push('');
    parts.push('【MEMORY SYSTEM】Memory library = structured memory of characters about {{user}} (JSON, saved by extension; separate MEMORY BLOCK per character per turn)');
    parts.push('[IMPORTANT!] - for = the owner of the memory (who remembers this). EVERY character who appears or interacts this turn needs their OWN memory block — one message may contain MULTIPLE memory blocks (one per character). ⚠️ NEVER write {{user}}/player name (玩家名)! The protagonist of the event ≠ memory owner: 小美 was groped → for:"小美"');
    parts.push('- MEMORY MANAGER duty (EVERY turn): for EACH character appearing or interacting this turn → analyze whether anything worth remembering happened for them (important dialogue/promises/emotions/new knowledge/relationship changes); if yes → output a memory block {"memory":{"for":"<that character>","json":{...FULL updated library...}}} (based on the injected current library: keep old content, only add/change/remove); if nothing worth remembering for a side character → skip their block. Main character block NEVER omitted: {"memory":{}} if empty');
    parts.push('- New character FIRST appearance (added to world state this turn) → initialize their memory in the SAME turn: 身份锚点 (称呼/关系/第一印象) at minimum — otherwise they will be a stranger every time they reappear');
    parts.push('- 事件叙事 when 必须用当前世界状态的准确时间（状态栏 ⏳ 显示什么就写什么：如 "第3日 辰时"/"8月13日 周二 上午10:30"）；🈲禁止「某日清晨」「晨时」这类模糊时间！');
    parts.push('- Example (single): {"memory":{"for":"小美","json":{"身份锚点":{"称呼":"桃桃","关系":"恋人","禁忌":[]},"事件叙事":[{"when":"8/13","what":"灯会告白","importance":5}],"情感纹理":{"基线":"和他在一起安心"},"知识图谱":{"喜好":"桂花糕"},"未完成":["陪她看烟火"]}}}');
    parts.push('- Example (multi-char, same message = multiple separate blocks): ```json {"memory":{"for":"示例角色","json":{"身份锚点":{"称呼":"主人","关系":"同住"},"事件叙事":[{"when":"第1日 辰时","what":"主人带我出门找小美玩","importance":3}]}}} ``` + ```json {"memory":{"for":"小美","json":{"身份锚点":{"称呼":"示例角色的邻居","关系":"初次见面"},"事件叙事":[{"when":"第1日 辰时","what":"示例角色带主人来我家玩","importance":2}]}}} ```');
    parts.push(`- Memory capacity limit: ${getMemCap()} chars TOTAL across all characters (excluding JSON syntax); multi-char scenes: keep side characters concise, drop lowest importance first`);
    parts.push('- If the user directly says 「记住xxx」 the extension already recorded it — do NOT write it again');
    const memErr = getLastMemError();
    if (memErr) {
        parts.push(memErr === 'json'
            ? '[NOTICE] Last memory write FAILED: invalid JSON (old memory kept) — fix and rewrite memory.json'
            : '[NOTICE] Last memory write FAILED: over capacity limit (old memory kept) — trim memory.json and rewrite');
    }

    // 🧠 上下文总结专家协议（v3 总结：用户拍板——总结块每轮必输出防出错；小总结20轮+隐藏；小总结20次后大总结压缩）
    parts.push('');
    parts.push('【CONTEXT SUMMARY EXPERT】Context Summary Expert — alongside Code Expert & Memory Manager');
    parts.push('- SUMMARY BLOCK: the 3rd JSON block after state & memory blocks — output EVERY turn, but DEFAULT EMPTY: {"summary":{}} (do NOT write content every turn — that wastes tokens!)');
    const sTrigger = (typeof getSummaryTrigger === 'function' ? getSummaryTrigger() : 'none');
    if (sTrigger === 'mini') {
        parts.push('[SUMMARY] NOW: this turn you MUST output a mini summary of the recent plot (a few sentences, ≤50 chars): {"summary":"..."} — it will be saved to the world book and old messages will be HIDDEN after this turn');
    } else if (sTrigger === 'now') {
        parts.push('[SUMMARY NOW] NOW: this turn you MUST output the COMPLETE compressed summary — compress ALL accumulated plot (and the old big summary if present) into: {"summary":{"timeline":[{"when":"精确时间","what":"..."}],"relations":{...},"unfinished":[...],"keyFacts":[...]}} — MUST cover the opening setup and ALL key plot turns; after this the old messages are HIDDEN and this summary is the ONLY complete record of past plot — missing = permanent loss!');
    }
    return parts.join('\n');
}

/** 字段 → 中文标签 */
const FIELD_LABELS = {
    time: '时辰', location: '地点', weather: '天气', season: '季节', day: '天数',
    name: '姓名', gender: '性别', age: '年龄', race: '种族',
    hp: '生命', mp: '魔力', gold: '金钱', money: '金钱', supplies: '物资',
    stamina: '体力', energy: '精力', satiety: '饱食', fatigue: '疲劳',
    cultivation: '境界', realm_progress: '突破',
    affection: '好感度', mood: '心情', relationship: '关系',
    hair: '发型发色', height: '身高', weight: '体重', build: '体型', skin: '肤色', face: '脸型', eyes: '眼睛', brows: '眉毛', nose: '鼻子', lips: '嘴唇', teeth: '牙齿', aura: '气质', scent: '体香',
    bust: '胸部', chest: '胸围', waist: '腰', hips: '臀', legs: '腿', feet: '脚', shoulders: '肩', collarbone: '锁骨',
    nipples: '乳头', areola: '乳晕', pubic: '阴毛', pussy: '小穴', labia: '阴唇', clit: '阴蒂', bodyhair: '体毛', sensitive: '敏感带',
    bra: '内衣', panties: '内裤', clothes: '衣服', coat: '外套', skirt: '裙子', socks: '袜子', shoes: '鞋', accessories: '饰品',
    ears: '耳朵', neck: '脖子', breasts: '乳房', nipples: '乳头', clit: '阴蒂', pussy: '小穴', cock: '阴茎', glans: '龟头', balls: '睾丸', prostate: '前列腺', ass: '臀', anus: '菊花', urethra: '尿道', hands: '手', feet: '脚', tail: '尾巴',
    family: '亲情', friendship: '友情', love: '爱情', lust: '性欲',
    collar: '项圈', gag: '口球', cuffs: '手铐', chastity: '贞操锁',
    virgin: '处子', experience: '经验', week: '周数',
};

/** 心情 → emoji */
const MOOD_EMOJI = {
    joy: '😊', happy: '🙂', calm: '😌', shy: '😳', flustered: '😖',
    angry: '😠', sad: '😢', excited: '🤩', curious: '🤔', neutral: '😐',
    love: '😍', nervous: '😰', cold: '😒', tired: '😪', determined: '😤',
};

const TAMING_LABELS = { ears: '耳朵', neck: '脖子', breasts: '乳房', nipples: '乳头', clit: '阴蒂', pussy: '小穴', cock: '阴茎', glans: '龟头', balls: '睾丸', prostate: '前列腺', ass: '臀', anus: '菊花', urethra: '尿道', hands: '手', feet: '脚', tail: '尾巴' };

/** 路径 → 中文标签（含世界类型动态货币名） */
function labelForPath(path) {
    const parts = String(path).split('.');
    const wt = resolveWorldType();
    const goldLabel = { xianxia: '灵石', wuxia: '银两', fantasy: '金币', scifi: '信用点', palace: '银两' }[wt] || '金钱';

    if (parts[0] === 'inventory' || parts[0] === 'npc_inventory' || parts[0] === 'currency' || parts[0] === 'world_events') {
        return parts.slice(1).join('.') || parts[0];  // 物品/事件名保留原文
    }
    if (parts[0] === 'factions') return '势力·' + parts.slice(1).join('.');
    if (parts[0] === 'story') return '剧情·' + parts.slice(1).join('.');
    if (parts[0].startsWith('npc_')) {
        if (parts[1] === 'taming' && parts[2]) return TAMING_LABELS[parts[2]] || parts[2];
        if (parts[1] === 'outfit' && parts[2]) return FIELD_LABELS[parts[2]] || parts[2];
        if (parts[1] === 'affections' && parts[2]) {
            const def = (settings.fieldOverrides?.multi_affection || []).find(d => d.key === parts[2]);
            return def?.label || { family: '亲情', friendship: '友情', love: '爱情', lust: '性欲' }[parts[2]] || parts[2];
        }
        // 自定义模块字段（npc_*.cm_xxx.field）
        if (parts[1]?.startsWith('cm_') && parts[2]) {
            const cm = (settings.customModules || []).find(m => m.id === parts[1]);
            const f = cm?.fields?.find(x => x.key === parts[2]);
            return f?.label || parts[2];
        }
        if (parts[1] === 'bondage' && parts[2]) return FIELD_LABELS[parts[2]] || parts[2];
        if (parts[1] === 'fluids' && parts[2]) return FIELD_LABELS[parts[2]] || parts[2];
        if (parts[1] === 'sex' && parts[2]) return FIELD_LABELS[parts[2]] || parts[2];
        if (parts[1] === 'pregnancy' && parts[2]) return FIELD_LABELS[parts[2]] || parts[2];
        if (parts[1] === 'equipment' && parts[2]) return FIELD_LABELS[parts[2]] || parts[2];
        if (parts[1] === 'inventory') return parts.slice(2).join('.');
        if (parts[2]) return parts.slice(2).join('.');
        return FIELD_LABELS[parts[1]] || parts[1];
    }
    if (parts[0] === 'player') {
        // 自定义模块字段（player.cm_xxx.field）
        if (parts[1]?.startsWith('cm_') && parts[2]) {
            const cm = (settings.customModules || []).find(m => m.id === parts[1]);
            const f = cm?.fields?.find(x => x.key === parts[2]);
            return f?.label || parts[2];
        }
        if (parts[1] === 'gold') return goldLabel;
        if (parts[2]) return FIELD_LABELS[parts[1]] || parts[1];
        return FIELD_LABELS[parts[1]] || parts[1];
    }
    if (parts[0].startsWith('cm_') && parts[1]) {
        const cm = (settings.customModules || []).find(m => m.id === parts[0]);
        const f = cm?.fields?.find(x => x.key === parts[1]);
        return f?.label || parts[1];
    }
    if (parts[0] === 'world') return FIELD_LABELS[parts[1]] || parts[1];
    return FIELD_LABELS[parts[0]] || parts[0];
}

function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function barHtml(label, value, max, color, min) {
    const mn = typeof min === 'number' ? min : 0;
    const v = Math.max(mn, Math.min(max, Number(value) ?? 0));
    if (mn < 0) {
        // 双向条：0 在中间，左负右正
        const total = max - mn;
        const pct = total > 0 ? Math.round((v - mn) / total * 100) : 50;
        return `<div class="ws-bar-row"><span class="ws-bar-label">${esc(label)}</span><div class="ws-bar ws-bar-bi"><div class="ws-bar-fill" style="width:${pct}%;background:${color}"></div></div><span class="ws-bar-val">${v}</span></div>`;
    }
    const pct = max > 0 ? Math.round(v / max * 100) : 0;
    return `<div class="ws-bar-row"><span class="ws-bar-label">${esc(label)}</span><div class="ws-bar"><div class="ws-bar-fill" style="width:${pct}%;background:${color}"></div></div><span class="ws-bar-val">${v}</span></div>`;
}

// v7.4.7：滚动位置模块级暂存——事件连发（MESSAGE_RECEIVED+CHARACTER_MESSAGE_RENDERED、swipe 多次触发）时
// 连续 renderPanel 会互相打架（第二次保存的是重建后未恢复的 0，把滚动清零）。用暂存值兜底：
// 保存时若 DOM 是刚重建的（scrollTop=0 但有历史暂存），沿用暂存值；恢复成功后清空暂存
let __wsSavedScroll = null;
const __wsSavedCardScrolls = new Map();   // cardId -> scrollTop
let __wsMemViewScroll = 0;                // v7.5.10：设置-记忆Tab视图滚动（#ws-mem-view 重建后恢复）

function renderPanel() {
    // M4.7：记录滚动位置，渲染后恢复（折叠/展开不再置顶——用户：东西多又要滑下去很头疼）
    // ⚠️ M4.7.1 修复：不能存元素引用（innerHTML 重建后旧元素销毁 isConnected=false 恢复被跳过）——存值+渲染后按选择器重查
    let savedScroll = null;      // 主面板滚动值
    const savedCardScrolls = []; // 独立卡 [id, scrollTop]
    try {
        const inner = document.getElementById('ws-panel')?.querySelector('.ws-panel-inner');
        if (inner) savedScroll = inner.scrollTop;
        // v7.4.7：重建后未恢复的 DOM（scrollTop=0）且有历史暂存 → 沿用暂存值，防连发清零
        if ((savedScroll === null || savedScroll === 0) && __wsSavedScroll !== null) savedScroll = __wsSavedScroll;
        // v7.5.10：记忆Tab视图滚动（设置-记忆页签，max-height滚动容器）
        const memView = document.getElementById('ws-mem-view');
        if (memView && memView.scrollTop > 0) __wsMemViewScroll = memView.scrollTop;
        document.querySelectorAll('.ws-npc-card-body').forEach(body => {
            const card = body.closest('.ws-npc-card');
            if (card && body.scrollTop > 0) savedCardScrolls.push([card.id, body.scrollTop]);
            else if (card && __wsSavedCardScrolls.has(card.id)) savedCardScrolls.push([card.id, __wsSavedCardScrolls.get(card.id)]);
        });
    } catch (e) { }
    // v7.4.7：渲染前把本次值暂存（供连发的下一次渲染沿用）
    if (savedScroll !== null) __wsSavedScroll = savedScroll;
    for (const [id, top] of savedCardScrolls) __wsSavedCardScrolls.set(id, top);
    try {
        renderPanelInner();
    } catch (e) {
        console.error('[WorldState] renderPanel 出错:', e);
        // 兜底：即使渲染失败也要确保独立卡清理/收回生效
        try {
            document.querySelectorAll('.ws-npc-card').forEach(card => {
                const key = card.id.replace('ws-npc-card-', '');
                if (!worldState[key] || !worldState[key]._detached) card.remove();
            });
        } catch (e2) { /* ignore */ }
    }
    try {
        requestAnimationFrame(() => {
            if (savedScroll !== null) {
                const inner = document.getElementById('ws-panel')?.querySelector('.ws-panel-inner');
                if (inner) {
                    inner.scrollTop = savedScroll;
                    __wsSavedScroll = null;   // v7.4.7：恢复成功，清暂存
                }
            }
            for (const [id, top] of savedCardScrolls) {
                const body = document.getElementById(id)?.querySelector('.ws-npc-card-body');
                if (body) {
                    body.scrollTop = top;
                    __wsSavedCardScrolls.delete(id);
                }
            }
            // v7.5.10：记忆Tab视图滚动恢复（切页签/重渲染不再置顶）
            if (__wsMemViewScroll > 0) {
                const memView = document.getElementById('ws-mem-view');
                if (memView && memView.scrollTop === 0) memView.scrollTop = __wsMemViewScroll;
            }
            // v7.4：记忆模块 <details> 折叠状态持久化——渲染后给新 details 绑 toggle（toggle 事件不冒泡，只能逐个绑）
            document.querySelectorAll('details.ws-mem-block').forEach(d => {
                if (d.dataset.wsMemBound) return;
                d.dataset.wsMemBound = '1';
                d.addEventListener('toggle', () => {
                    try {
                        // v7.5.14：优先用 data-mem-key（精确 charName）——文本解析会被 ⭐ 前缀/格式变化搞漂移（用户实测：点开记忆点其他又自己关）
                        const name = d.dataset.memKey || (() => {
                            const card = d.closest('.ws-npc-card, .ws-npc');
                            const nameEl = card?.querySelector('.ws-npc-name');
                            return nameEl?.textContent?.trim();
                        })();
                        if (name) window.__wsExpandedMem[name] = d.open;
                    } catch (e) { }
                });
            });
        });
    } catch (e) { }
}

// ============================================================
// v5.0 外观系统：CSS 变量应用器 + 预设主题 + 深路径读写
// ============================================================
/** v6.6：主面板比例选项（持久化 panelRatio，缩放手柄按比例锁定） */
const PANEL_RATIOS = ['9:16', '16:9', '1:1', '4:3', '3:4', '3:2', '2:3', '16:10', '10:16', '21:9'];

/** 深路径读（'textColors.title'） */
function getDeep(obj, path) { return String(path).split('.').reduce((o, k) => o?.[k], obj); }
/** 深路径写（null/空 = 删除回默认；父级缺失则放弃，防御） */
function setDeep(obj, path, val) {
    const parts = String(path).split('.');
    let o = obj;
    for (let i = 0; i < parts.length - 1; i++) {
        if (!o || typeof o !== 'object') return;
        o = o[parts[i]] = o[parts[i]] || {};
    }
    if (!o || typeof o !== 'object') return;
    if (val === null || val === undefined || val === '') delete o[parts[parts.length - 1]];
    else o[parts[parts.length - 1]] = val;
}

/** 把 settings.appearance 全部刷成目标元素根 CSS 变量（只设自定义值，默认走 CSS fallback） */
function applyAppearanceVarsTo(el) {
    if (!el) return;
    const ap = settings.appearance || {};
    const set = (k, v) => (v !== null && v !== undefined && v !== '') ? el.style.setProperty(k, v) : el.style.removeProperty(k);
    set('--ws-accent', ap.accent || '#7c5cff');
    const tc = ap.textColors || {};
    set('--ws-text-title', tc.title || null);
    set('--ws-text-sub', tc.subTitle || null);
    set('--ws-text-body', tc.body || null);
    set('--ws-text-dim', tc.dim || null);
    const fs = ap.fontSizes || {};
    set('--ws-fs-title', fs.title != null ? fs.title + 'px' : null);
    set('--ws-fs-sub', fs.subTitle != null ? fs.subTitle + 'px' : null);
    set('--ws-fs-body', fs.body != null ? fs.body + 'px' : null);
    set('--ws-radius', ap.panelRadius != null ? ap.panelRadius + 'px' : null);
    // v6.4：区域底色六拆分（各区域独立颜色+透明度）
    set('--ws-panel-bg', ap.panelBg || null);
    set('--ws-panel-bgop', ap.panelBgOp != null ? String(ap.panelBgOp) : null);
    set('--ws-card-bg', ap.cardBg || null);   // 卡片块（兼容旧键）
    set('--ws-card-bgop', ap.cardBgOpacity != null ? String(ap.cardBgOpacity) : null);
    set('--ws-npc-bg', ap.npcBg || null);
    set('--ws-npc-bgop', ap.npcBgOp != null ? String(ap.npcBgOp) : null);
    set('--ws-main-bg', ap.mainBg || null);
    set('--ws-main-bgop', ap.mainBgOp != null ? String(ap.mainBgOp) : null);
    set('--ws-subsec-bg', ap.subsecBg || null);
    set('--ws-subsec-bgop', ap.subsecBgOp != null ? String(ap.subsecBgOp) : null);
    set('--ws-float-bg', ap.floatBg || null);
    set('--ws-float-bgop', ap.floatBgOp != null ? String(ap.floatBgOp) : null);
}
/** v5.0.2：主面板 + 所有独立卡片（split 分离模式在 #ws-panel 外，必须单独刷，否则改了不生效） */
function applyAppearanceVars(panel) {
    applyAppearanceVarsTo(panel);
    document.querySelectorAll('.ws-npc-card, .ws-player-card').forEach(el => applyAppearanceVarsTo(el));
}

/** v5.0.3：数值条颜色统一合并（默认 ← 卡配置 ← 用户外观设置），主面板/split卡三处共用 */
function mergedColors() {
    const defaults = { affection: '#ff6b9d', hp: '#4ecdc4', mp: '#5b8def', progress: '#ffd166', taming: '#c084fc', threat: '#ff6b6b' };
    return { ...defaults, ...(uiConfig.colors || {}), ...((settings.appearance || {}).barColors || {}) };
}

/** v5.0 预设主题（一键整套换装） */
const APPEARANCE_PRESETS = {
    '暗夜紫': { accent: '#7c5cff', textColors: { title: '#e8e4f8', subTitle: '#b8b2d6', body: '#cfc9e8', dim: '#8a85a8' }, cardBg: '#1e1a30', cardBgOpacity: 0.72, barColors: { affection: '#ff6b9d', hp: '#4ecdc4', mp: '#5b8def', progress: '#ffd166', taming: '#c084fc' } },
    '樱花粉': { accent: '#ff6b9d', textColors: { title: '#fff0f5', subTitle: '#e0a8bc', body: '#f0ccd8', dim: '#a07890' }, cardBg: '#2a1a22', cardBgOpacity: 0.72, barColors: { affection: '#ff5c8a', hp: '#4ecdc4', mp: '#c084fc', progress: '#ffd166', taming: '#ff8ab0' } },
    '翡翠绿': { accent: '#2ecc71', textColors: { title: '#e8fff2', subTitle: '#9fd4b4', body: '#c6e8d2', dim: '#6f987f' }, cardBg: '#14241a', cardBgOpacity: 0.72, barColors: { affection: '#ff6b9d', hp: '#2ecc71', mp: '#4ecdc4', progress: '#ffd166', taming: '#7ee0a8' } },
    '曜石金': { accent: '#ffd166', textColors: { title: '#fff7e6', subTitle: '#d9c69c', body: '#eadfc2', dim: '#998b6e' }, cardBg: '#26200f', cardBgOpacity: 0.75, barColors: { affection: '#ff6b6b', hp: '#ffd166', mp: '#5b8def', progress: '#ffb84d', taming: '#e0a060' } },
    '冰雪蓝': { accent: '#5b8def', textColors: { title: '#eaf2ff', subTitle: '#a4bce0', body: '#c6d4f0', dim: '#7488ac' }, cardBg: '#161c2e', cardBgOpacity: 0.72, barColors: { affection: '#ff6b9d', hp: '#4ecdc4', mp: '#5b8def', progress: '#ffd166', taming: '#8ab4ff' } },
};
function applyThemePreset(name) {
    const p = APPEARANCE_PRESETS[name];
    if (!p) return;
    const ap = settings.appearance;
    ap.accent = p.accent;
    ap.textColors = { ...p.textColors };
    ap.barColors = { ...p.barColors };
    ap.cardBg = p.cardBg;
    ap.cardBgOpacity = p.cardBgOpacity;
    saveSettings();
    renderPanel();
}

function renderPanelInner() {
    ensureState();
    const panel = document.getElementById('ws-panel');
    if (!panel || !worldState) return;

    // 应用外观：主题色/背景/位置/尺寸
    const ap = settings.appearance || {};
    // 面板模式 class（任何分支都应用）
    const mode = ap.mode || 'card';
    panel.classList.remove('ws-mode-card', 'ws-mode-sidebar', 'ws-mode-banner', 'ws-mode-compact');
    panel.classList.add('ws-mode-' + mode);
    applyAppearanceVars(panel);   // v5.0：主题色/文字/字号/圆角/卡片底 全量 CSS 变量
    if (ap.bg) {
        const bgOp = Math.min(1, Math.max(0, ap.bgOpacity ?? 0.55));
        if (ap.bg.startsWith('data:') || ap.bg.startsWith('/user/files/') || ap.bg.startsWith('/files/')) {
            // base64 或服务器 URL 直接当背景
            // 压暗用渐变叠加在图片前面（background-color 在图片下面会被完全盖住，无效！）
            panel.style.setProperty('background-image', `linear-gradient(rgba(18, 16, 32, ${bgOp.toFixed(2)}), rgba(18, 16, 32, ${bgOp.toFixed(2)})), url(${ap.bg})`, 'important');
            panel.style.setProperty('background-size', 'cover', 'important');
            panel.style.setProperty('background-position', 'center', 'important');
            panel.style.setProperty('background-color', 'transparent', 'important');
            panel.removeAttribute('data-bgkey');
        } else {
            panel.setAttribute('data-bgkey', ap.bg);
        }
    } else {
        panel.style.setProperty('background-image', '');
        panel.style.setProperty('background-color', '');
        panel.removeAttribute('data-bgkey');
    }
    if (ap.x != null && ap.y != null) {
        panel.style.left = ap.x + 'px';
        panel.style.top = ap.y + 'px';
        panel.style.right = 'auto';
        panel.style.bottom = 'auto';
    }
    if (ap.w) panel.style.width = ap.w + 'px';
    // v6.6：比例锁定——高度按比例算（自由模式用 ap.h）
    if (ap.panelRatio && ap.panelRatio !== 'free') {
        const [rw, rh] = ap.panelRatio.split(':').map(Number);
        const w = ap.w || panel.offsetWidth || 330;
        panel.style.height = Math.round(w * rh / rw) + 'px';
    } else if (ap.h) {
        panel.style.height = ap.h + 'px';
    }

    const mods = enabledModules();
    // v5.0.3：数值条颜色三级合并统一走 mergedColors（默认 ← 卡配置 ← 用户自定义外观）
    const colors = mergedColors();
    const world = worldState.world || {};
    const player = worldState.player || {};
    const inv = worldState.inventory || {};
    const npcs = Object.entries(worldState).filter(([k]) => k.startsWith('npc_'));

    // v6.5.3：顶部栏移到滚动区外（#ws-panel flex column 下固定不滚动）——否则设置界面长了要滚到顶才能点 ✕
    let html = `<div class="ws-topbar"><span class="ws-top-title">🌐 世界状态</span><button class="ws-setbtn" id="ws-setbtn">${settingsOpen ? '✕' : '⚙️'}</button></div>`;
    html += '<div class="ws-panel-inner">';

    // 设置视图
    if (settingsOpen) {
        panel.classList.add('ws-settings-open');
        html += renderSettings();
        html += '</div>';
        panel.innerHTML = html;
        // v5.7：设置界面打开时独立卡片也照常渲染——否则卡片交互（折叠/收回/齿轮）调 renderPanel
        // 走设置分支不重渲卡片 → 点了没反应（用户实测「只能拖动，无法收回和点击模块展开」）
        renderDetachedCards(enabledModules());
        bindSettingsEvents();
        return;
    } else {
        panel.classList.remove('ws-settings-open');
    }

    // 世界横幅（M4.8.1：day + time 拼接——修仙「第3日 辰时」/ 都市「8月13日 周二 上午10:30」）
    if (mods.world) {
        const tParts = [];
        if (groupOn('world', '天数') && world.day) tParts.push(world.day);
        if (groupOn('world', '时间') && world.time) tParts.push(world.time);
        html += `<div class="ws-worldbar">
            ${tParts.length ? `<span>⏳ ${esc(tParts.join(' '))}</span>` : ''}
            ${groupOn('world', '地点') && world.location ? `<span>📍 ${esc(world.location)}</span>` : ''}
            ${groupOn('world', '天气') && world.weather ? `<span>${esc(world.weather)}</span>` : ''}
            ${groupOn('world', '季节') && world.season ? `<span>${esc(world.season)}</span>` : ''}
        </div>`;
    }

    // 世界扩展区块（事件/势力/剧情，按 moduleOrder 顺序）
    const worldExtOrder = getModuleOrder().filter(mk => ['world_events', 'factions', 'story_progress'].includes(mk));
    for (const wk of worldExtOrder) {
        if (wk === 'world_events' && mods.world_events && worldState.world_events && Object.keys(worldState.world_events).length) {
            html += `<div class="ws-card"><div class="ws-card-title">📯 世界事件</div><div class="ws-inv">`;
            for (const [k] of Object.entries(worldState.world_events)) {
                html += `<span class="ws-item">${esc(k)}</span>`;
            }
            html += `</div></div>`;
        }
        if (wk === 'factions' && mods.factions && worldState.factions && Object.keys(worldState.factions).length) {
            html += `<div class="ws-card"><div class="ws-card-title">🏛️ 势力</div>`;
            for (const [k, v] of Object.entries(worldState.factions)) {
                if (typeof v === 'number') html += barHtml(k, v, 100, colors.progress);
            }
            html += `</div>`;
        }
        if (wk === 'story_progress' && mods.story_progress && worldState.story) {
            html += `<div class="ws-card"><div class="ws-card-title">📜 剧情</div><div class="ws-inv">`;
            if (worldState.story.chapter) html += `<span class="ws-item">${esc(worldState.story.chapter)}</span>`;
            html += `</div></div>`;
        }
    }

    // 玩家卡（可折叠，_playerDetached 时隐藏为独立卡；背包合并进玩家卡内）
    if (mods.player && !worldState._playerDetached) {
        const pkey = 'player';
        const open = expandedSections[pkey] !== false;
        const apP = settings.appearance || {};
        const uAvatar = apP.playerAvatar || ((user_avatar && user_avatar !== 'none') ? getThumbnailUrl('persona', user_avatar) : null);
        const wtKey2 = resolveWorldType();
        const showLevel2 = wtKey2 !== 'urban' && wtKey2 !== 'sci-fi';   // 都市/星际不显示等级
        const invEntries = Object.entries(inv);
        // v7.1：玩家名渲染兜底——快照是默认占位（User/{{user}}/玩家）时用 ST 实时 name1，避免「读取不到用户名」
        const pname = (player.name && player.name !== 'User' && player.name !== 'user' && player.name !== '玩家' && player.name !== '{{user}}')
            ? player.name : ((name1 && name1.trim()) || '玩家');
        // v7.1：玩家性别徽章——显示当前性别；auto/未设置时高亮提示去设置（新用户不知道要设性别，面板必须可见）
        const gBadge = player.gender === 'female' ? '<span class="ws-tag ws-tag-sm" style="color:#ff8ab8">♀ 女</span>'
            : player.gender === 'male' ? '<span class="ws-tag ws-tag-sm">♂ 男</span>'
            : '<span class="ws-tag ws-tag-sm" style="background:rgba(255,170,60,.18);color:#ffab4d" title="在 ⚙️设置 → 🌍基础 → 玩家性别 里设置">⚧ 性别未设置</span>';
        html += `<div class="ws-card ws-collapsible">
            <div class="ws-card-title ws-ch" data-sec="${pkey}">
                <div class="ws-npc-row1">
                    <span class="ws-npc-avatar ws-player-avatar">${uAvatar ? (isImgKey(uAvatar) ? `<img class="ws-avatar" data-imgkey="${esc(uAvatar)}" src="" alt="">` : `<img class="ws-avatar" src="${esc(uAvatar)}" alt="">`) : '🧙'}</span>
                    <span class="ws-pname">${esc(pname)}</span>
                    <button class="ws-npc-detach" data-player-detach="1" title="展开为独立卡片">⛶</button>
                    <span class="ws-arrow">${open ? '▾' : '▸'}</span>
                </div>
                <div class="ws-npc-row2">
                    ${gBadge}
                    ${player.cultivation ? `<span class="ws-realm">${esc(player.cultivation)}</span>` : ''}
                    ${typeof player.level === 'number' && showLevel2 ? `<span class="ws-tag ws-tag-sm">Lv.${esc(player.level)}</span>` : ''}
                </div>
            </div>
            ${open ? `<div class="ws-secbody">
                ${typeof player.realm_progress === 'number' ? barHtml('突破', player.realm_progress, 100, colors.progress) : ''}
                ${typeof player.hp === 'number' ? barHtml(fieldLabel('hp'), player.hp, player.hp_max || 100, colors.hp) : ''}
                ${typeof player.mp === 'number' ? barHtml(fieldLabel('mp'), player.mp, player.mp_max || 100, colors.mp) : ''}
                ${typeof player.stamina === 'number' && fieldOn('player_status', 'stamina') ? barHtml(fieldLabel('stamina'), player.stamina, 100, colors.hp) : ''}
                ${typeof player.energy === 'number' && fieldOn('player_status', 'energy') ? barHtml(fieldLabel('energy'), player.energy, 100, colors.progress) : ''}
                ${typeof player.satiety === 'number' && fieldOn('player_status', 'satiety') ? barHtml(fieldLabel('satiety'), player.satiety, 100, colors.hp) : ''}
                ${typeof player.fatigue === 'number' && fieldOn('player_status', 'fatigue') ? barHtml(fieldLabel('fatigue'), player.fatigue, 100, colors.mp) : ''}
                ${typeof player.money === 'number' ? `<div class="ws-gold">💰 ${esc(player.money)}</div>` : ''}
                ${typeof player.gold === 'number' ? `<div class="ws-gold">💰 ${esc(player.gold)}${player.gold_label ? ' ' + esc(player.gold_label) : ''}</div>` : ''}
                ${typeof player.supplies === 'number' ? `<div class="ws-gold">📦 ${esc(player.supplies)}</div>` : ''}
                ${typeof player.threat === 'number' ? barHtml('威胁', player.threat, 100, colors.threat) : ''}
                ${typeof player.fame === 'number' ? `<div class="ws-tag">名望 ${esc(player.fame)}</div>` : ''}
                ${player.period ? `<div class="ws-tag">经期:${esc(player.period)}</div>` : ''}
                ${mods.currency && worldState.currency && Object.keys(worldState.currency).length ? Object.entries(worldState.currency).map(([k, v]) => `<div class="ws-tag">🪙 ${esc(k)}:${esc(v)}</div>`).join('') : ''}
                ${mods.inventory ? `<div class="ws-card-sec">🎒 背包</div><div class="ws-inv">${invEntries.length === 0 ? '<span class="ws-dim">空空如也</span>' : invEntries.map(([name, count]) => `<div class="ws-item"><span class="ws-item-name">${esc(name)}</span><span class="ws-item-count">×${esc(count)}</span></div>`).join('')}</div>` : ''}
            </div>` : ''}
        </div>`;
    }

    // 角色列表（split 模式下角色是独立卡片，主面板不重复显示）
    if (mods.npc_list || mods.npc_core) {
        const shown = npcs.filter(([, npc]) => npc && typeof npc === 'object' && !npc._detached);
        html += `<div class="ws-card"><div class="ws-card-title">👥 角色 (${shown.length})</div>`;
        if (shown.length === 0) html += `<span class="ws-dim">暂无角色</span>`;
        for (const [key, npc] of shown) {
            if (!npc || typeof npc !== 'object') continue;
            html += renderNpcCard(key, npc, colors, mods);
        }
        html += `</div>`;
    }

    // 自定义字段区块
    const cfs = getCustomFields();
    if (cfs.length) {
        html += `<div class="ws-card"><div class="ws-card-title">📋 自定义</div>`;
        for (const f of cfs) {
            const val = getValueByPath(worldState, f.path);
            if (val === undefined) continue;
            if (f.type === 'bar') {
                html += barHtml(f.label, val, f.max || 100, colors.progress);
            } else if (f.type === 'num') {
                html += `<div class="ws-gold">${esc(f.label)}: ${esc(val)}</div>`;
            } else if (f.type === 'status') {
                const st = val === 'off' ? 'off' : (val === '半脱' ? '半' : 'on');
                html += `<span class="ws-oitem ${st}">${esc(f.label)}·${esc(val)}</span>`;
            } else {
                html += `<span class="ws-tag ws-tag-field"><b>${esc(f.label)}</b> ${esc(val)}</span>`;
            }
        }
        html += `</div>`;
    }

    // 自定义模块（player/world 目标）渲染在主面板
    const cmPanel = getCustomModules().filter(m => m.on !== false && m.target !== 'npc' && m.fields?.length);
    for (const cm of cmPanel) {
        const data = cm.target === 'player' ? worldState.player?.[cm.id] : worldState[cm.id];
        if (!data || typeof data !== 'object' || !Object.keys(data).length) continue;
        html += `<div class="ws-card"><div class="ws-card-title">${cm.icon || '📌'} ${esc(cm.name || cm.id)}</div>`;
        for (const f of cm.fields) {
            if (!(f.key in data)) continue;
            html += renderFieldHtml(f, data[f.key], colors);
        }
        html += `</div>`;
    }

    html += `<div class="ws-footer">WorldState v2 · ${resolveWorldType() === 'auto' ? 'auto' : WORLD_TYPES[resolveWorldType()]?.name}</div>`;
    html += '</div>';

    panel.innerHTML = html;
    // 独立角色卡片（_detached 的渲染成浮动卡）
    renderDetachedCards(mods);
    ensureResizeHandle();   // renderPanel 的 innerHTML 会清掉手柄，重新确保
    bindPanelEvents();
    loadImgAsync();   // 异步加载 IndexedDB 图片
}

// ============================================================
// 模块化渲染 v3：按 getModuleOrder() 顺序渲染各模块区块
// ============================================================

/** 按字段定义渲染单个字段（bar/num/text/status） */
function renderFieldHtml(f, value, colors) {
    const v = value;
    if (f.type === 'status') {
        const st = v === 'off' ? 'off' : (v === '半脱' ? '半' : 'on');
        return `<span class="ws-oitem ${st}">${esc(f.label)}·${esc(v ?? 'off')}</span>`;
    }
    if (f.type === 'text') {
        if (v === undefined || v === '' || v === '无') return '';
        // v7.4.9：去掉默认 📌 图标（一排📌很丑）——改成「标签:值」紧凑 chip，标签带色
        return `<span class="ws-tag ws-tag-field"><b>${esc(f.label)}</b> ${esc(v)}</span>`;
    }
    // bar / num：数值类
    if (v === undefined || v === null) return '';
    const color = colors[f.colorKey] || colors.progress;
    return barHtml(f.label, v, f.max || 100, color, f.min || 0);
}

/** 模块区块标题（可折叠） */
function secTitleHtml(key, npcKey, icon, title, colors) {
    return `<div class="ws-subsec-title ws-ch" data-sec="${npcKey}.${key}">${icon} ${esc(title)} <span class="ws-arrow">${expandedSections[npcKey + '.' + key] !== false ? '▾' : '▸'}</span></div>`;
}

/** v4.9 种族 → 调教兽化部位判定（人类无耳朵/尾巴调教项；兽娘/猫娘/狐娘等才有） */
function raceTamingParts(race) {
    const r = String(race || '');
    // 尾巴：兽类/恶魔系（精灵是长耳朵但无尾巴）
    const tail = /兽|猫|狐|犬|狼|兔|龙|恶魔|魅魔|蛇|蜥/.test(r);
    // 耳朵：兽耳或精灵尖耳
    const ears = /兽|猫|狐|犬|狼|兔|精灵|恶魔|魅魔/.test(r);
    return { ears, tail };
}

/** v4.11 性别 → 调教部位判定（用户实报：男角色调教里还是小穴/阴蒂——字段写死女性向的 bug）
 * 女性专属：breasts/clit/pussy/urethra；男性专属：cock/glans/balls/prostate；扶她/双性：全显示 */
const FEMALE_TAMING_KEYS = ['breasts', 'clit', 'pussy', 'urethra'];
const MALE_TAMING_KEYS = ['cock', 'glans', 'balls', 'prostate'];
function genderTamingParts(gender) {
    const g = String(gender || '');
    const futa = /扶她|futa|双性/i.test(g);
    const male = !futa && (/男|男性|male/i.test(g));
    // 未知性别按女性显示（绝大多数卡是女性）
    return { showFemale: futa || !male, showMale: futa || male };
}

/** 渲染内置模块区块（按字段定义），返回 html 片段或 '' */
function renderNpcModuleBlock(moduleKey, key, npc, colors, mods, forCard) {
    const defs = getModuleFieldDefs(moduleKey);
    let html = '';
    switch (moduleKey) {
        case 'multi_affection': {
            if (!(mods.multi_affection || forCard) || !npc.affections) return '';
            html += `<div class="ws-subsec">${secTitleHtml('affections', key, '💗', '多维好感', colors)}`;
            if (expandedSections[key + '.affections'] !== false) {
                for (const f of defs) {
                    if (!fieldOn('multi_affection', f.key)) continue;
                    if (f.key in npc.affections) html += renderFieldHtml(f, npc.affections[f.key], colors);
                }
            }
            html += `</div>`;
            return html;
        }
        case 'taming': {
            if (!(mods.taming || forCard) || !npc.taming) return '';
            html += `<div class="ws-subsec">${secTitleHtml('taming', key, '🔗', '调教', colors)}`;
            if (expandedSections[key + '.taming'] !== false) {
                html += '<div class="ws-taming-grid">';
                const parts = raceTamingParts(npc.race);   // v4.9：按种族过滤兽化部位
                const gparts = genderTamingParts(npc.gender);   // v4.11：按性别过滤部位（男角色不显示小穴/阴蒂）
                for (const f of defs) {
                    if (f.key === 'ears' && !parts.ears) continue;
                    if (f.key === 'tail' && !parts.tail) continue;
                    if (FEMALE_TAMING_KEYS.includes(f.key) && !gparts.showFemale) continue;
                    if (MALE_TAMING_KEYS.includes(f.key) && !gparts.showMale) continue;
                    if (!fieldOn('taming', f.key)) continue;
                    if (f.key in npc.taming) html += renderFieldHtml(f, npc.taming[f.key], colors);
                }
                html += '</div>';
            }
            html += `</div>`;
            return html;
        }
        case 'appearance': {
            if (!(mods.appearance || forCard) || !npc.appearance) return '';
            html += `<div class="ws-subsec">${secTitleHtml('appearance', key, '💃', '外貌身材', colors)}`;
            if (expandedSections[key + '.appearance'] !== false) {
                // v4.9.2：按 外貌/身材/私密 三分组展示（用户覆盖字段时退回平铺）
                const groups = settings.fieldOverrides?.appearance ? null : BUILTIN_FIELD_DEFS.appearance?.groups;
                const flat = Object.values(npc.appearance).some(v => v !== undefined && v !== '' && v !== '无');
                if (!flat && !groups) html += `<span class="ws-dim">未设定</span>`;
                if (!groups) {
                    html += '<div class="ws-taming-grid">';
                    for (const f of defs) {
                        if (!fieldOn('appearance', f.key)) continue;
                        if (f.key in npc.appearance) html += renderFieldHtml(f, npc.appearance[f.key], colors);
                    }
                    html += '</div>';
                } else {
                    // M4.6 美化：三分组（外貌/身材/私密）+ 每组二级折叠（复用 data-sec 折叠机制）
                    const GROUP_ICONS = { '外貌': '🪞', '身材': '🌷', '私密': '🔞' };
                    for (const [gname, gkeys] of Object.entries(groups)) {
                        if (!groupOn('appearance', gname)) continue;   // v7.5 组级开关：私密默认关
                        const items = gkeys.filter(k => {
                            const v = npc.appearance[k];
                            return v !== undefined && v !== '' && v !== '无';
                        });
                        // v7.5.10：组开关开了就显示组（字段全空也显示空态）——聊天中途开组时让用户看到组已生效（原 !items.length continue 导致开了看不见）
                        const gkey2 = key + '.appearance.g.' + gname;
                        const gOpen = expandedSections[gkey2] !== false;
                        html += `<div class="ws-app-group"><div class="ws-app-group-head ws-ch" data-sec="${esc(gkey2)}" title="点击折叠/展开 ${gname}">${GROUP_ICONS[gname] || '📋'} ${esc(gname)} <span class="ws-app-count">${items.length}</span><span class="ws-app-arrow">${gOpen ? '▾' : '▸'}</span></div>`;
                        if (gOpen) {
                            html += `<div class="ws-taming-grid">`;
                            if (items.length) {
                                for (const k of items) {
                                    const f = defs.find(d => d.key === k);
                                    if (f) html += renderFieldHtml(f, npc.appearance[k], colors);
                                }
                            } else {
                                html += `<span class="ws-dim">（未设定——后续剧情互动后自动记录）</span>`;
                            }
                            html += `</div>`;
                        }
                        html += `</div>`;
                    }
                    if (!flat) html += `<span class="ws-dim">未设定</span>`;
                }
            }
            html += `</div>`;
            return html;
        }
        case 'outfit': {
            if (!(mods.outfit || forCard) || !npc.outfit) return '';
            html += `<div class="ws-subsec">${secTitleHtml('outfit', key, '👗', '服装', colors)}`;
            if (expandedSections[key + '.outfit'] !== false) {
                html += `<div class="ws-outfit">`;
                const entries = Object.entries(npc.outfit);
                if (entries.length === 0) html += `<span class="ws-dim">未穿着/未设定</span>`;
                for (const [k, v] of entries) {
                    const state = v === 'off' ? 'off' : (v === '半脱' ? '半' : 'on');
                    html += `<span class="ws-oitem ${state}">${esc(k)}·${esc(v)}</span>`;
                }
                html += `</div>`;
            }
            html += `</div>`;
            return html;
        }
        case 'effects': {
            if (!(mods.effects || forCard) || !npc.effects || !Object.keys(npc.effects).length) return '';
            html += `<div class="ws-subsec"><div class="ws-subsec-title">💊 状态</div><div class="ws-inv">`;
            for (const [k] of Object.entries(npc.effects)) html += `<span class="ws-item">${esc(k)}</span>`;
            html += `</div></div>`;
            return html;
        }
        case 'bondage': {
            if (!(mods.bondage || forCard) || !npc.bondage) return '';
            const onItems = Object.entries(npc.bondage).filter(([k, v]) => v === 'on' && fieldOn('bondage', k));
            if (!onItems.length) return '';
            html += `<div class="ws-subsec"><div class="ws-subsec-title">⛓️ 束缚</div><div class="ws-outfit">`;
            for (const [k, v] of onItems) {
                const f = defs.find(d => d.key === k);
                html += `<span class="ws-oitem off">${esc(f?.label || k)}·${esc(v)}</span>`;
            }
            html += `</div></div>`;
            return html;
        }
        case 'equipment': {
            if (!(mods.equipment || forCard) || !npc.equipment) return '';
            const items = Object.entries(npc.equipment).filter(([, v]) => v && v !== '无');
            if (!items.length) return '';
            html += `<div class="ws-subsec"><div class="ws-subsec-title">⚔️ 装备</div><div class="ws-inv">`;
            for (const [k, v] of items) {
                const f = defs.find(d => d.key === k);
                html += `<span class="ws-item">${esc(f?.label || k)}:${esc(v)}</span>`;
            }
            html += `</div></div>`;
            return html;
        }
        case 'npc_inventory': {
            if (!(mods.npc_inventory || forCard) || !npc.inventory) return '';
            html += `<div class="ws-subsec"><div class="ws-subsec-title">👜 背包</div><div class="ws-inv">`;
            const invEntries = Object.entries(npc.inventory);
            if (invEntries.length === 0) html += `<span class="ws-dim">空空如也</span>`;
            for (const [k, v] of invEntries) html += `<span class="ws-item">${esc(k)}×${esc(v)}</span>`;
            html += `</div></div>`;
            return html;
        }
        case 'fluids': {
            if (!(mods.fluids || forCard) || !npc.fluids) return '';
            html += `<div class="ws-subsec"><div class="ws-subsec-title">💧 体液</div>`;
            for (const f of defs) {
                if (!fieldOn('fluids', f.key)) continue;
                if (f.key in npc.fluids && npc.fluids[f.key] !== 0) html += renderFieldHtml(f, npc.fluids[f.key], colors);
            }
            html += `</div>`;
            return html;
        }
        case 'sex_exp': {
            if (!(mods.sex_exp || forCard) || !npc.sex) return '';
            html += `<div class="ws-subsec"><div class="ws-subsec-title">🔥 性经验</div>`;
            if ('virgin' in npc.sex) html += `<span class="ws-tag">${npc.sex.virgin ? '处子' : '已破身'}</span>`;
            if (typeof npc.sex.experience === 'number') html += renderFieldHtml(defs.find(d => d.key === 'experience') || { label: '经验', max: 100 }, npc.sex.experience, colors);
            html += `</div>`;
            return html;
        }
        case 'pregnancy': {
            if (!(mods.pregnancy || forCard) || !npc.pregnancy || !npc.pregnancy.state || npc.pregnancy.state === '无') return '';
            html += `<div class="ws-subsec"><div class="ws-subsec-title">🤰 孕期</div><span class="ws-tag">${esc(npc.pregnancy.state)} ${npc.pregnancy.weeks ? esc(npc.pregnancy.weeks) + '周' : ''}</span></div>`;
            return html;
        }
        case 'bloodline': {
            if (!(mods.bloodline || forCard) || !npc.blood) return '';
            const items = Object.entries(npc.blood).filter(([, v]) => v && v !== '普通' && v !== '');
            if (!items.length) return '';
            html += `<div class="ws-subsec"><div class="ws-subsec-title">🐉 血脉体质</div><div class="ws-inv">`;
            for (const [k, v] of items) {
                const f = defs.find(d => d.key === k);
                html += `<span class="ws-item">${esc(f?.label || k)}:${esc(v)}</span>`;
            }
            html += `</div></div>`;
            return html;
        }
        default:
            return '';
    }
}

/** 渲染自定义模块区块（npc 目标） */
function renderCustomNpcModule(cm, key, npc, colors, forCard) {
    const data = npc[cm.id];
    if (!data || typeof data !== 'object') return '';
    const icon = cm.icon || '📌';
    const title = cm.name || cm.id;
    let html = `<div class="ws-subsec">${secTitleHtml(cm.id, key, icon, title, colors)}`;
    if (expandedSections[key + '.' + cm.id] !== false) {
        const color = colors.progress;
        for (const f of cm.fields || []) {
            if (f.key in data) html += renderFieldHtml(f, data[f.key], { progress: color, ...colors });
        }
    }
    html += `</div>`;
    return html;
}

/** v7.5.21 D-三层性格模型：三层优先读取——先取分层值（traits/dispositions/pulse），回退旧平铺字段（affection/mood/relationship）。 */
function npcVal(npc, layer, key, legacyKey) {
    if (!npc || typeof npc !== 'object') return undefined;
    const lv = npc[layer];
    if (lv && typeof lv === 'object' && lv[key] !== undefined) return lv[key];
    if (legacyKey !== undefined && npc[legacyKey] !== undefined) return npc[legacyKey];
    return undefined;
}

/** v7.5.21 D-三层性格模型区块渲染：traits 只读 chips（🔒性格固定）/ dispositions 关系层 / pulse 情绪层（自动衰减） */
function renderPersonality3Block(key, npc, colors) {
    let html = '';
    // ① traits：性格天花板（只读展示，不可被事件改写）
    const tr = npc?.traits;
    if (tr && typeof tr === 'object' && Object.keys(tr).length) {
        html += `<div class="ws-subsec">${secTitleHtml('traits', key, '🧬', '性格', colors)}`;
        if (expandedSections[key + '.traits'] !== false) {
            html += `<div class="ws-traits">`;
            for (const [k, v] of Object.entries(tr)) {
                if (typeof v !== 'number') continue;
                html += `<span class="ws-trait" title="性格天花板：登场时设定，剧情事件不可改写">${esc(k)} <b>${v}</b></span>`;
            }
            html += `<span class="ws-dim" style="font-size:10px">🔒 性格固定</span></div>`;
        }
        html += `</div>`;
    }
    // ② dispositions：关系信任层（随剧情漂移）
    const d = npc?.dispositions;
    if (d && typeof d === 'object') {
        const trust = typeof d.trust === 'number' ? d.trust : undefined;
        const rel2 = d.relationship !== undefined ? d.relationship : undefined;
        html += `<div class="ws-subsec">${secTitleHtml('dispositions', key, '💞', '关系', colors)}`;
        if (expandedSections[key + '.dispositions'] !== false) {
            if (typeof trust === 'number') html += barHtml('信任', trust, 100, colors.progress);
            if (rel2) html += `<span class="ws-tag">关系：${esc(rel2)}</span>`;
        }
        html += `</div>`;
    }
    // ③ pulse：情绪兴奋层（每轮自动衰减）
    const p = npc?.pulse;
    if (p && typeof p === 'object') {
        const mk = p.mood !== undefined ? p.mood : undefined;
        const ex = typeof p.excitement === 'number' ? p.excitement : undefined;
        html += `<div class="ws-subsec">${secTitleHtml('pulse', key, '🌊', '情绪', colors)}`;
        if (expandedSections[key + '.pulse'] !== false) {
            if (mk && MOOD_EMOJI[mk]) html += `<span class="ws-tag">${MOOD_EMOJI[mk]} ${esc(mk)}</span>`;
            if (typeof ex === 'number') html += barHtml('兴奋', ex, 100, colors.progress);
            html += `<span class="ws-dim" style="font-size:10px">↺ 每轮自动衰减</span>`;
        }
        html += `</div>`;
    }
    return html;
}

function renderNpcCard(key, npc, colors, mods, forCard) {
    const name = npc.name || key.replace('npc_', '');
    const ch = characters?.[this_chid];
    const isMain = ch?.name && (ch.name === name || ch.name.includes(name) || name.includes(ch.name));
    const open = forCard ? true : (expandedChars[key] !== false);
    // v7.5.21 D-三层性格模型：三层优先读取（pulse.mood / dispositions.relationship），回退旧平铺字段
    const moodKey = npcVal(npc, 'pulse', 'mood', 'mood');
    const mood = moodKey ? (MOOD_EMOJI[moodKey] || '❔') : '';
    const relKey = npcVal(npc, 'dispositions', 'relationship', 'relationship');
    const rel = relKey ? `<span class="ws-rel">${esc(relKey)}</span>` : '';

    const npcAvatar = npc.avatar || (isMain && ch?.avatar && ch.avatar !== 'none'
        ? getThumbnailUrl('avatar', ch.avatar)
        : null);
    const npcEmoji = npc.avatarEmoji || (npc.gender === '男' ? '👨' : '👩');
    const npcImgTag = npcAvatar
        ? (!isImgKey(npcAvatar) ? `<img class="ws-avatar ws-avatar-sm" src="${esc(npcAvatar)}" alt="">` : `<img class="ws-avatar ws-avatar-sm" data-imgkey="${esc(npcAvatar)}" src="" alt="">`)
        : '';
    const npcIcon = `<span class="ws-avatar-click" data-npc-avatar-pick="${key}" title="点击换头像">${npcImgTag || npcEmoji}</span>`;
    let html = '';
    if (!forCard) {
        html += `<div class="ws-npc ${isMain ? 'ws-main' : ''}">
        <div class="ws-npc-head ws-ch" data-char="${key}">
            <div class="ws-npc-row1">
                <span class="ws-npc-avatar">${npcIcon}</span>
                <span class="ws-npc-name">${isMain ? '⭐' : ''}${esc(name)}</span>
                <button class="ws-npc-detach" data-npc-detach="${key}" title="展开为独立卡片">⛶</button>
                <span class="ws-arrow">${open ? '▾' : '▸'}</span>
            </div>
            <div class="ws-npc-row2">
                ${rel}
                ${npc.race ? `<span class="ws-tag">${esc(npc.race)}</span>` : ''}
                ${npc.gender ? `<span class="ws-tag">${esc(npc.gender)}</span>` : ''}
                ${typeof npc.age === 'number' && npc.age > 0 ? `<span class="ws-tag">${esc(npc.age)}岁</span>` : ''}
            </div>
            <span class="ws-npc-mood" title="${esc(moodKey || '')}">${mood}</span>
        </div>`;

        if (!open) {
            // 折叠态：好感迷你条 + 🧠 记忆徽章（提示有记忆，展开看详情）
            const affectionMini = npcVal(npc, 'dispositions', 'affection', 'affection');
            if (typeof affectionMini === 'number') {
                html += `<div class="ws-minibar"><div class="ws-bar"><div class="ws-bar-fill" style="width:${Math.min(100, affectionMini)}%;background:${colors.affection}"></div></div><span class="ws-bar-val">${affectionMini}</span></div>`;
            }
            try {
                const memCount = typeof getCharacterMemoryCount === 'function' ? getCharacterMemoryCount(name) : 0;
                if (memCount > 0) html += `<span class="ws-mem-badge" title="有 ${memCount} 类记忆，展开查看">🧠${memCount}</span>`;
            } catch (e) { }
            html += `</div>`;
            return html;
        }
    }

    html += `<div class="ws-secbody${forCard ? ' ws-card-secbody' : ''}">`;
    const affectionVal = npcVal(npc, 'dispositions', 'affection', 'affection');
    if (typeof affectionVal === 'number') html += barHtml('好感', affectionVal, 100, colors.affection);
    if (typeof npc.hp === 'number') html += barHtml('气血', npc.hp, npc.hp_max || 100, colors.hp);
    // v7.5.21 D-三层性格模型：traits/dispositions/pulse 区块（好感条已在上方，dispositions 区块显示信任/关系）
    html += renderPersonality3Block(key, npc, colors);

    if (npc.cultivation) {
        if (typeof npc.cultivation === 'object') {
            html += `<div class="ws-subsec"><div class="ws-subsec-title">⛰️ 修为</div>`;
            if (npc.cultivation.realm) html += `<span class="ws-tag">${esc(npc.cultivation.realm)}</span>`;
            if (typeof npc.cultivation.progress === 'number') html += barHtml('突破', npc.cultivation.progress, 100, colors.progress);
            html += `</div>`;
        } else {
            html += `<div class="ws-tag">⛰️ ${esc(npc.cultivation)}</div>`;
        }
    }

    // 模块化渲染：按 getModuleOrder() 顺序输出各模块区块（内置 + 自定义 + 🧠记忆 v4.5 可排序）
    const order = getModuleOrder();
    const npcModKeys = order.filter(mk => {
        if (mk === 'memory') return isModuleOn('memory');   // M4.4：记忆模块可开关（原无条件显示）
        const def = getModuleDef(mk);
        if (!def) return false;
        // v7.5.15：自定义模块也要查 cm.on——原只查 target，关闭的自定义模块还显示在卡片上（用户「关了还渲染」隐患）
        if (def.custom) return def.target === 'npc' && def.on !== false;
        return ['multi_affection', 'taming', 'appearance', 'outfit', 'equipment', 'physiology', 'effects', 'bondage', 'fluids', 'sex_exp', 'pregnancy', 'npc_inventory', 'bloodline'].includes(mk);
    });
    for (const mk of npcModKeys) {
        if (mk === 'memory') {
            // 🧠 记忆模块（可折叠，空也显示占位；分离式自动带上）
            try {
                const memHtml = typeof getCharacterMemoryHtml === 'function' ? getCharacterMemoryHtml(name) : '';
                if (memHtml) html += memHtml;
            } catch (e) { }
            continue;
        }
        const def = getModuleDef(mk);
        if (def.custom) {
            html += renderCustomNpcModule(def, key, npc, colors, forCard);
        } else {
            html += renderNpcModuleBlock(mk, key, npc, colors, mods, forCard);
        }
    }

    html += `</div>`;
    if (!forCard) html += `</div>`;
    return html;
}

// ============================================================
// 设置视图
// ============================================================
function renderSettings() {
    let html = `<div class="ws-settings">`;
    // ===== Tab 导航 =====
    const tabs = [
        ['appearance', '🎨 外观'],
        ['general', '⚙️ 常规'],
        ['modules', '🧩 模块'],
        ['storage', '💾 存储'],
        ['memory', '🧠 记忆'],
        ['log', '📜 记录'],
    ];
    html += `<div class="ws-set-tabs">`;
    for (const [tk, tn] of tabs) {
        html += `<button class="ws-set-tab${settingsTab === tk ? ' ws-set-tab-active' : ''}" data-tab="${tk}">${tn}</button>`;
    }
    html += `</div>`;

    // ===== Tab 1：外观（纯外观——M5.2 重新分组：非外观项移到 ⚙️ 常规） =====
    if (settingsTab === 'appearance') {
        // v7.5.2：外观 tab 折叠区默认全折叠（用户钦定「所有都要初始折叠」；v5.0.2 的默认展开已撤销）
        ['apTheme', 'apBg', 'apText', 'apBars', 'apLayout'].forEach(k => { if (foldState[k] === undefined) foldState[k] = false; });
        const ap = settings.appearance || {};
        const gd = (k, d) => getDeep(ap, k) ?? d;
        // 行构建器：颜色行（带恢复默认）/ 滑杆行
        const colorRow = (key, label, def) => `<div class="ws-set-group"><span class="ws-set-label">${label}</span><input type="color" class="ws-ap-ctl" data-ap="${key}" value="${esc(gd(key, def))}" style="width:34px;height:24px;padding:0;border:none;background:none;cursor:pointer"><span class="ws-ap-val" data-for="${key}" style="font-size:11px;color:#8a85a8">${esc(gd(key, def))}</span><button class="ws-setbtn ws-ap-reset" data-ap="${key}" title="恢复默认">↺</button></div>`;
        const sliderRow = (key, label, min, max, step, def, unit, pct) => {
            const raw = pct ? Math.round(gd(key, def) * 100) : gd(key, def);
            return `<div class="ws-set-group"><span class="ws-set-label">${label}</span><input type="range" class="ws-ap-ctl" data-ap="${key}" data-unit="${unit}"${pct ? ' data-pct="1"' : ''} min="${min}" max="${max}" step="${step}" value="${raw}" style="flex:1;accent-color:var(--ws-accent,#7c5cff)"><span class="ws-ap-val" data-for="${key}" style="width:42px;text-align:right;font-size:11px">${raw}${unit}</span></div>`;
        };
        const fold = (id, icon, title, inner) => `<div class="ws-fold"><div class="ws-fold-head" data-fold="${id}">${icon} ${title}<span class="ws-fold-arrow">${foldState[id] ? '▾' : '▸'}</span></div>${foldState[id] ? `<div class="ws-fold-body">${inner}</div>` : ''}</div>`;

        // 🎨 主题
        let themeHtml = `<div class="ws-set-group" style="flex-wrap:wrap;gap:4px"><span class="ws-set-label">预设主题</span>`;
        for (const name of Object.keys(APPEARANCE_PRESETS)) themeHtml += `<button class="ws-cf-preset" data-theme="${esc(name)}">${esc(name)}</button>`;
        themeHtml += `</div>`;
        themeHtml += colorRow('accent', '主题色', '#7c5cff');
        themeHtml += `<div class="ws-set-group" style="flex-wrap:wrap;gap:4px"><span class="ws-set-label">快速换色</span>`;
        ['#7c5cff', '#ff6b9d', '#4ecdc4', '#5b8def', '#ffd166', '#ff6b6b', '#c084fc', '#ff9f43', '#2ecc71', '#ffffff'].forEach(c => {
            themeHtml += `<button class="ws-accent-swatch" data-accent="${c}" style="background:${c};${c === '#ffffff' ? 'border:1px solid #888' : ''}" title="${c}"></button>`;
        });
        themeHtml += `</div>`;
        html += fold('apTheme', '🎨', '主题', themeHtml);

        // 🖼️ 背景与面板
        let bgHtml = `<div class="ws-set-group"><span class="ws-set-label">面板背景</span><label class="ws-setbtn ws-upload-btn" style="cursor:pointer;flex:1;text-align:center">📁 选择图片<input type="file" id="ws-bg" accept="image/*" style="display:none"></label>${ap.bg ? `<button class="ws-setbtn" id="ws-bg-clear">✖</button>` : ''}</div>`;
        bgHtml += `<div class="ws-set-group"><span class="ws-set-label" title="主面板背景图的压暗程度：往左拉背景图更清晰，往右拉文字更易读">背景透明度</span><input type="range" id="ws-bg-opacity" min="0" max="100" step="1" value="${Math.round((ap.bgOpacity ?? 0.55) * 100)}" style="flex:1;accent-color:var(--ws-accent,#7c5cff)"><span id="ws-bg-opacity-val" style="width:42px;text-align:right;font-size:11px">${Math.round((ap.bgOpacity ?? 0.55) * 100)}%</span></div>`;
        // v6.4：区域底色六拆分——各区域独立颜色+透明度（用户：全糊一个色不好看）
        const areaRow = (label, cKey, cDef, oKey, oDef) => `
<div class="ws-set-group" style="align-items:center">
  <span class="ws-set-label" style="width:62px;flex-shrink:0">${label}</span>
  <input type="color" class="ws-ap-ctl" data-ap="${cKey}" value="${gd(cKey, cDef)}" style="width:30px;height:22px;padding:0;border:none;background:none;cursor:pointer" title="${label}颜色">
  <input type="range" class="ws-ap-ctl" data-ap="${oKey}" data-pct="1" min="0" max="100" step="1" value="${Math.round(gd(oKey, oDef) * 100)}" style="flex:1;accent-color:var(--ws-accent,#7c5cff)" title="${label}透明度">
  <span class="ws-ap-val" data-for="${oKey}" style="width:38px;text-align:right;font-size:10.5px;color:var(--ws-text-dim,#8a85a8)">${Math.round(gd(oKey, oDef) * 100)}%</span>
</div>`;
        bgHtml += `<div class="ws-set-label" style="margin:4px 0 2px;font-weight:700">🎨 区域底色（独立调整）</div>`;
        bgHtml += areaRow('面板底色', 'panelBg', '#181622', 'panelBgOp', 1);
        bgHtml += areaRow('卡片块底色', 'cardBg', '#ffffff', 'cardBgOpacity', 1);
        bgHtml += areaRow('角色行底色', 'npcBg', '#ffffff', 'npcBgOp', 1);
        bgHtml += areaRow('主角卡底色', 'mainBg', '#7c5cff', 'mainBgOp', 0.08);
        bgHtml += areaRow('子模块底色', 'subsecBg', '#ffffff', 'subsecBgOp', 1);
        bgHtml += areaRow('独立卡底色', 'floatBg', '#121020', 'floatBgOp', 0.94);
        bgHtml += sliderRow('panelRadius', '面板圆角', 0, 28, 1, 14, 'px');
        html += fold('apBg', '🖼️', '背景与面板', bgHtml);

        // 🔤 文字
        let textHtml = colorRow('textColors.title', '主标题颜色', '#e8e4f8');
        textHtml += colorRow('textColors.subTitle', '副标题颜色', '#b8b2d6');
        textHtml += colorRow('textColors.body', '正文颜色', '#cfc9e8');
        textHtml += colorRow('textColors.dim', '暗淡文字', '#8a85a8');
        textHtml += sliderRow('fontSizes.title', '主标题字号', 10, 18, 1, 13, 'px');
        textHtml += sliderRow('fontSizes.subTitle', '副标题字号', 10, 16, 0.5, 12.5, 'px');
        textHtml += sliderRow('fontSizes.body', '正文字号', 11, 16, 0.5, 13, 'px');
        html += fold('apText', '🔤', '文字', textHtml);

        // 📊 数值条
        let barsHtml = colorRow('barColors.affection', '好感条', '#ff6b9d');
        barsHtml += colorRow('barColors.hp', '生命条', '#4ecdc4');
        barsHtml += colorRow('barColors.mp', '魔力条', '#5b8def');
        barsHtml += colorRow('barColors.progress', '通用进度', '#ffd166');
        barsHtml += colorRow('barColors.taming', '调教条', '#c084fc');
        barsHtml += colorRow('barColors.threat', '威胁条', '#ff6b6b');
        html += fold('apBars', '📊', '数值条颜色', barsHtml);

        // 📐 布局
        let layoutHtml = `<div class="ws-set-group"><span class="ws-set-label">面板模式</span><select id="ws-mode">`;
        for (const [mk, mn] of Object.entries(PANEL_MODES)) layoutHtml += `<option value="${mk}" ${(ap.mode || 'card') === mk ? 'selected' : ''}>${mn}</option>`;
        layoutHtml += `</select></div>`;
        layoutHtml += `<div class="ws-set-group" style="flex-wrap:wrap"><span class="ws-set-label" style="width:100%">比例（缩放手柄按比例锁定）</span><div style="display:flex;flex-wrap:wrap;gap:4px">${PANEL_RATIOS.map(r => `<button class="ws-cf-preset" id="ws-ratio-${r.replace(':', '-')}" style="${(ap.panelRatio || '') === r ? 'outline:2px solid var(--ws-accent,#7c5cff)' : ''}">${r}</button>`).join('')}<button class="ws-cf-preset" id="ws-ratio-free" style="${(ap.panelRatio || '') === 'free' ? 'outline:2px solid var(--ws-accent,#7c5cff)' : ''}">自由</button></div></div>`;
        layoutHtml += `<div class="ws-set-group"><span class="ws-set-label">悬浮球大小</span><input type="range" id="ws-toggle-size" min="48" max="240" step="8" value="${ap.toggleSize || 168}" style="flex:1;accent-color:var(--ws-accent,#7c5cff)"><span id="ws-toggle-size-val" style="width:42px;text-align:right;font-size:11px">${ap.toggleSize || 168}px</span></div>`;
        layoutHtml += `<div style="font-size:11px;color:#8a85a8">💡 拖动面板顶部空白处可移动，右下角可缩放</div>`;
        html += fold('apLayout', '📐', '布局', layoutHtml);

        // 底部：一键还原所有外观设置（v5.0.3：全清 appearance，含背景图/模式/位置）
        html += `<button class="ws-setbtn" id="ws-ap-reset-all" style="margin-top:8px;width:100%;background:color-mix(in srgb, #ff6b6b 22%, transparent)">↺ 一键还原所有外观设置</button>`;
    }

    // ===== Tab 2：常规（M5.2 重新分组——基础/正文字数/音效/播报从外观移出） =====
    if (settingsTab === 'general') {
        ['apSound', 'apAnnounce'].forEach(k => { if (foldState[k] === undefined) foldState[k] = false; });
        const ap = settings.appearance || {};
        const gd = (k, d) => getDeep(ap, k) ?? d;
        const colorRow = (key, label, def) => `<div class="ws-set-group"><span class="ws-set-label">${label}</span><input type="color" class="ws-ap-ctl" data-ap="${key}" value="${esc(gd(key, def))}" style="width:34px;height:24px;padding:0;border:none;background:none;cursor:pointer"><span class="ws-ap-val" data-for="${key}" style="font-size:11px;color:#8a85a8">${esc(gd(key, def))}</span><button class="ws-setbtn ws-ap-reset" data-ap="${key}" title="恢复默认">↺</button></div>`;
        const sliderRow = (key, label, min, max, step, def, unit, pct) => {
            const raw = pct ? Math.round(gd(key, def) * 100) : gd(key, def);
            return `<div class="ws-set-group"><span class="ws-set-label">${label}</span><input type="range" class="ws-ap-ctl" data-ap="${key}" data-unit="${unit}"${pct ? ' data-pct="1"' : ''} min="${min}" max="${max}" step="${step}" value="${raw}" style="flex:1;accent-color:var(--ws-accent,#7c5cff)"><span class="ws-ap-val" data-for="${key}" style="width:42px;text-align:right;font-size:11px">${raw}${unit}</span></div>`;
        };
        const fold = (id, icon, title, inner) => `<div class="ws-fold"><div class="ws-fold-head" data-fold="${id}">${icon} ${title}<span class="ws-fold-arrow">${foldState[id] ? '▾' : '▸'}</span></div>${foldState[id] ? `<div class="ws-fold-body">${inner}</div>` : ''}</div>`;

        // 🌍 基础（横排并排：世界类型 | 玩家性别 | 状态块格式校验，提示收进悬停 title 不占格子）
        let baseHtml = `<div class="ws-set-row">`;
        baseHtml += `<div class="ws-set-group ws-set-grow" title="自动=按角色卡描述/人格/场景关键词检测，或手动指定"><div class="ws-set-label">世界类型</div><select id="ws-worldtype">`;
        for (const [k, v] of Object.entries(WORLD_TYPES)) baseHtml += `<option value="${k}" ${settings.worldType === k ? 'selected' : ''}>${v.name}</option>`;
        baseHtml += `</select></div>`;
        baseHtml += `<div class="ws-set-group ws-set-grow" title="影响剧情称呼与身体部位；没设置时面板显示「⚧ 性别未设置」"><div class="ws-set-label">玩家性别</div><select id="ws-gender">`;
        baseHtml += `<option value="auto" ${settings.playerGender === 'auto' ? 'selected' : ''}>自动（按角色卡推断）</option><option value="male" ${settings.playerGender === 'male' ? 'selected' : ''}>男</option><option value="female" ${settings.playerGender === 'female' ? 'selected' : ''}>女</option>`;
        baseHtml += `</select></div>`;
        // v7.3：状态块格式校验开关
        const fcMode = settings.formatCheck || 'strict';
        baseHtml += `<div class="ws-set-group ws-set-grow" title="格式不对时看板娘弹气泡+重新生成按钮，状态/记忆不更新"><div class="ws-set-label">状态块格式校验</div><select id="ws-formatcheck">`;
        baseHtml += `<option value="strict" ${fcMode === 'strict' ? 'selected' : ''}>严格（全查）</option><option value="loose" ${fcMode === 'loose' ? 'selected' : ''}>宽松（只查有无状态块）</option><option value="off" ${fcMode === 'off' ? 'selected' : ''}>关闭</option>`;
        baseHtml += `</select></div>`;
        // v7.5.22：D20检定模式（学自MVU规则引擎——关键判定掷骰由解析端生成/校验，模型不可自行脑补成败）
        const d20Cfg = settings.d20 || {};
        baseHtml += `<div class="ws-set-group ws-set-grow" title="开启后：关键判定（攻击/技能/说服/潜行/危险动作）必须在状态块里声明 check，由扩展掷 d20 判定（DC锁定+结果下一轮注入），模型不可自行脑补成败"><div class="ws-set-label">D20检定</div><select id="ws-d20mode">`;
        baseHtml += `<option value="off" ${!d20Cfg.on ? 'selected' : ''}>关闭</option><option value="on" ${d20Cfg.on ? 'selected' : ''}>开启</option>`;
        baseHtml += `</select> <input type="number" id="ws-d20dc" min="1" max="30" value="${d20Cfg.defaultDC ?? 12}" title="默认难度DC（模型未写dc时使用）" style="width:52px;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.12);color:inherit;border-radius:6px;padding:2px 6px;font-size:11px"></div>`;
        baseHtml += `</div>`;
        html += `<div class="ws-set-label" style="margin-top:8px">🌍 基础</div>` + baseHtml;

        // ✍️ 正文字数
        const blPreset = gd('bodyLength', '800');
        let blHtml = `<div class="ws-set-group" style="flex-wrap:wrap;gap:4px"><span class="ws-set-label" style="width:100%">正文字数（注入提示词要求 LLM 控制正文长度）</span>`;
        for (const [p, lb] of [['400', '短 400'], ['800', '中 800'], ['1600', '长 1600'], ['custom', '自定义']]) {
            blHtml += `<button class="ws-cf-preset ws-bodylen-preset" data-bl="${p}" style="${blPreset === p ? 'outline:2px solid var(--ws-accent,#7c5cff)' : ''}">${lb}</button>`;
        }
        blHtml += `</div>`;
        blHtml += `<div class="ws-set-group"${blPreset === 'custom' ? '' : ' style="display:none"'} id="ws-bodylen-custom-row"><span class="ws-set-label">字数</span><input type="range" id="ws-bodylen-custom" min="200" max="3000" step="100" value="${gd('bodyLengthCustom', 800)}" style="flex:1;accent-color:var(--ws-accent,#7c5cff)"><span class="ws-ap-val" id="ws-bodylen-custom-val" style="width:44px;text-align:right;font-size:11px">${gd('bodyLengthCustom', 800)}</span></div>`;
        html += `<div class="ws-set-label" style="margin-top:8px">✍️ 正文字数</div>` + blHtml;

        // 🔊 音效（v5.8 点击音效 / v5.9 多音效切换）
        let sndHtml = `<div class="ws-set-group"><span class="ws-set-label">点击音效</span><input type="checkbox" class="ws-ap-ctl" data-ap="clickSound" ${ap.clickSound !== false ? 'checked' : ''} style="accent-color:var(--ws-accent,#7c5cff)"></div>`;
        sndHtml += `<div class="ws-set-group"><span class="ws-set-label">音效类型</span><select class="ws-ap-ctl" data-ap="clickSoundType">`;
        for (const [k, v] of Object.entries(CLICK_SOUNDS)) {
            sndHtml += `<option value="${k}" ${(ap.clickSoundType || 'click') === k ? 'selected' : ''}>${CLICK_SOUND_LABELS[k]}</option>`;
        }
        sndHtml += `</select></div>`;
        sndHtml += `<div class="ws-set-group"><span class="ws-set-label">音效音量</span><input type="range" class="ws-ap-ctl" data-ap="clickSoundVol" data-unit="%" min="0" max="100" step="5" value="${Math.round((ap.clickSoundVol ?? 0.25) * 100)}" style="flex:1;accent-color:var(--ws-accent,#7c5cff)"><span class="ws-ap-val" data-for="clickSoundVol" style="width:42px;text-align:right;font-size:11px">${Math.round((ap.clickSoundVol ?? 0.25) * 100)}%</span></div>`;
        html += fold('apSound', '🔊', '音效', sndHtml);

        // 📢 播报（v6.0 看板娘状态播报：分组/条数/折叠汇总）
        let annHtml = `<div class="ws-set-group"><span class="ws-set-label" title="气泡最多显示多少个角色组；超出折叠成汇总行">最大显示组数</span><input type="range" class="ws-ap-ctl" data-ap="announceGroups" data-unit="组" min="1" max="8" step="1" value="${ap.announceGroups ?? 3}" style="flex:1;accent-color:var(--ws-accent,#7c5cff)"><span class="ws-ap-val" data-for="announceGroups" style="width:42px;text-align:right;font-size:11px">${ap.announceGroups ?? 3}组</span></div>`;
        annHtml += `<div class="ws-set-group"><span class="ws-set-label" title="每个角色组内最多展开多少条；超出折叠成「更新N项」">每组最多条目</span><input type="range" class="ws-ap-ctl" data-ap="announcePerGroup" data-unit="条" min="1" max="6" step="1" value="${ap.announcePerGroup ?? 3}" style="flex:1;accent-color:var(--ws-accent,#7c5cff)"><span class="ws-ap-val" data-for="announcePerGroup" style="width:42px;text-align:right;font-size:11px">${ap.announcePerGroup ?? 3}条</span></div>`;
        annHtml += `<div class="ws-set-group"><span class="ws-set-label" title="鼠标指着面板的元素时，看板娘会冒气泡解说/吐槽（v6.5）">看板娘解说</span><input type="checkbox" class="ws-ap-ctl" data-ap="toggleTips" ${ap.toggleTips !== false ? 'checked' : ''} style="accent-color:var(--ws-accent,#7c5cff)"></div>`;
        annHtml += `<div style="font-size:11px;color:#8a85a8">🎉 新角色加入永远显示在第一条，不会被折叠</div>`;
        html += fold('apAnnounce', '📢', '播报', annHtml);

        // 底部：一键还原常规设置（v7.5：基础/正文字数/音效/播报全部回默认，方便对比新版本效果）
        html += `<button class="ws-setbtn" id="ws-gen-reset" style="margin-top:8px;width:100%;background:color-mix(in srgb, #ff6b6b 22%, transparent)">↺ 一键还原常规设置</button>`;
    }

    // ===== Tab 2：模块（三个折叠区：顺序/开关/字段） =====
    if (settingsTab === 'modules') {
        const cmList = getCustomModules();
        const cfs = getCustomFields();
        const EDITABLE_MODS = ['multi_affection', 'taming', 'appearance', 'physiology', 'fluids', 'sex_exp', 'equipment', 'bondage', 'pregnancy', 'bloodline'];

        // ① 模块顺序（折叠区）——按分组显示，组可整体拖动排序；只显示开启的模块
        const orderList = getModuleOrder();
        // 自定义模块归组：player→🧙 玩家组 / world→🌍 世界组 / npc→👥 角色组
        const customGroupOf = (cm) => cm?.target === 'player' ? 'player' : cm?.target === 'world' ? 'world' : 'npc';
        // 组 → [模块key]（只保留开启的，保持 orderList 相对顺序）
        const groupSeq = [];
        const groupMap = {};
        for (const mk of orderList) {
            if (!isModuleOn(mk)) continue;   // M4.4：记忆模块也有开关了（原 v4.5 无开关总是显示）
            const def = getModuleDef(mk);
            if (!def) continue;
            const g = def.custom ? customGroupOf(def) : (MODULE_GROUPS[mk] || 'advanced');
            if (!groupMap[g]) { groupMap[g] = []; groupSeq.push(g); }
            groupMap[g].push(mk);
        }
        const GROUP_ICONS = { core: '⭐', world: '🌍', player: '🧙', npc: '👥', nsfw: '🔞', advanced: '🔬' };
        html += `<div class="ws-fold">
            <div class="ws-fold-head" data-fold="order" title="点击展开/收起">🔀 模块顺序 <span style="font-size:11px;color:#8a85a8">（抓卡片=整组排序；拖模块左侧☰=单独排序）</span><span class="ws-fold-arrow">${foldState.order ? '▾' : '▸'}</span></div>`;
        if (foldState.order) {
            html += `<div class="ws-fold-body">
                <div id="ws-mod-order" class="ws-mod-order">`;
            for (const g of groupSeq) {
                const gname = GROUP_NAMES[g] || `📦 ${g}`;
                html += `<div class="ws-mod-group" draggable="true" data-group="${esc(g)}" title="拖动整个分组排序">
                    <div class="ws-mod-group-title">${GROUP_ICONS[g] || '📦'} ${esc(gname)} <span class="ws-mod-group-count">${groupMap[g].length}</span><span class="ws-mod-group-hint">☰ 拖动</span></div>`;
                for (const mk of groupMap[g]) {
                    const mod = getModuleDef(mk);
                    if (!mod) continue;
                    const label = mod.custom ? (mod.icon || '📌') + ' ' + (mod.name || mk) : mod.icon + ' ' + mod.name;
                    // v4.9.1：模块行本体不可拖（抓住=拖整个分组，老手感）；左侧 ☰ 把手单独拖此模块
                    html += `<div class="ws-mod-order-item" data-modkey="${esc(mk)}"><span class="ws-mod-drag-handle" draggable="true" title="拖动调整此模块顺序（组内/跨组均可）">☰</span>${esc(label)}</div>`;
                }
                html += `</div>`;
            }
            html += `</div>
                <button class="ws-setbtn" id="ws-mod-order-reset" style="margin-top:4px;width:100%;font-size:11px">↺ 恢复默认顺序</button>
            </div>`;
        }
        html += `</div>`;

        // ② 模块开关（折叠区）——分组卡片 + 网格排列
        html += `<div class="ws-fold">
            <div class="ws-fold-head" data-fold="toggles" title="点击展开/收起">🧩 模块开关 <span style="font-size:11px;color:#8a85a8">（悬停看说明，开关后自动刷新顺序）</span><span class="ws-fold-arrow">${foldState.toggles ? '▾' : '▸'}</span></div>`;
        if (foldState.toggles) {
            html += `<div class="ws-fold-body">
                <div class="ws-set-label" style="font-size:11px;color:#8a85a8">一键配置：</div>
                <div class="ws-cf-presets">`;
            for (const [qk, qc] of Object.entries(QUICK_CONFIGS)) {
                html += `<button class="ws-cf-preset" data-quick="${qk}" title="${esc(qc.desc)}">${qc.name}</button>`;
            }
            html += `</div>`;
            // 按分组渲染成卡片（复用分组卡片视觉）
            for (const [gkey, gname] of Object.entries(GROUP_NAMES)) {
                const groupMods = Object.entries(MODULES).filter(([key]) => (MODULE_GROUPS[key] || 'advanced') === gkey);
                if (gkey === 'npc') groupMods.push(['memory', { icon: '🧠', name: '记忆' }]);   // M4.4：记忆模块开关（挂角色组）
                if (!groupMods.length) continue;
                html += `<div class="ws-mod-group">
                    <div class="ws-mod-group-title">${GROUP_ICONS[gkey] || '📦'} ${esc(gname)} <span class="ws-mod-group-count">${groupMods.length}</span></div>
                    <div class="ws-mod-toggle-grid">`;
                for (const [key, mod] of groupMods) {
                    const isCore = CORE_MODULES.includes(key);
                    html += `<div class="ws-mod-item">`;
                    html += `<label class="ws-set-item" title="${esc(MODULE_DESCS[key] || '')}"><input type="checkbox" data-mod="${key}" ${settings.modules[key] !== false ? 'checked' : ''}> ${mod.icon} ${mod.name}${isCore ? ' <span class="ws-core">核心</span>' : ''}</label>`;
                    // v7.5 组级字段开关 chips（有分组的模块显示）
                    const gs = getGroups(key);
                    if (gs) {
                        html += `<div class="ws-mod-groups">`;
                        for (const [gname] of Object.entries(gs)) {
                            const gon = groupOn(key, gname);
                            html += `<button class="ws-mod-gchip${gon ? '' : ' off'}" data-gmod="${key}" data-ggroup="${esc(gname)}" title="模块内「${esc(gname)}」字段${gon ? '开' : '关'}：关=面板不显示+LLM不注入（数据保留）">${esc(gname)} ${gon ? '✓' : '✗'}</button>`;
                        }
                        html += `</div>`;
                    }
                    html += `</div>`;
                }
                html += `</div></div>`;
            }
            // 自定义模块开关（全部显示，checkbox 反映 on 状态）
            const allCms = settings.customModules || [];
            if (allCms.length) {
                html += `<div class="ws-mod-group">
                    <div class="ws-mod-group-title">📦 自定义 <span class="ws-mod-group-count">${allCms.length}</span></div>
                    <div class="ws-mod-toggle-grid">`;
                for (const cm of allCms) {
                    const tgt = cm.target === 'player' ? '🧙' : cm.target === 'world' ? '🌍' : '👥';
                    html += `<label class="ws-set-item" title="自定义模块 · 挂 ${tgt}"><input type="checkbox" data-cm-mod="${esc(cm.id)}" ${cm.on !== false ? 'checked' : ''}> ${cm.icon || '📌'} ${esc(cm.name || cm.id)} ${tgt}</label>`;
                }
                html += `</div></div>`;
            }
            html += `</div>`;
        }
        html += `</div>`;

        // ③ 字段（折叠区：编辑模块字段 + 新建模块 + 自定义字段）
        html += `<div class="ws-fold">
            <div class="ws-fold-head" data-fold="fields" title="点击展开/收起">⚙️ 字段管理 <span style="font-size:11px;color:#8a85a8">（编辑/新建/自定义字段）</span><span class="ws-fold-arrow">${foldState.fields ? '▾' : '▸'}</span></div>`;
        if (foldState.fields) {
            html += `<div class="ws-fold-body">
                <div class="ws-set-label" style="margin-top:4px">✏️ 编辑模块字段 <span style="font-size:11px;color:#8a85a8">（如多维好感可删亲情、加愧疚）</span></div>
                <select id="ws-fedit-mod" style="width:100%;margin-bottom:6px">
                <option value="">— 选一个模块 —</option>`;
            for (const mk of EDITABLE_MODS) {
                const mod = MODULES[mk];
                if (mod) html += `<option value="${mk}">${mod.icon} ${mod.name}</option>`;
            }
            html += `</select>
                <div id="ws-fedit-body"></div>
                <div class="ws-set-label" style="margin-top:10px">🆕 新建模块 <span style="font-size:11px;color:#8a85a8">（一组字段，可挂在角色/玩家/世界上）</span></div>
                <div class="ws-cf-row"><input id="ws-cm-name" placeholder="模块名（如：心理状态）" style="flex:1.4"><input id="ws-cm-icon" placeholder="图标 emoji" style="width:56px"><select id="ws-cm-target"><option value="npc">角色</option><option value="player">玩家</option><option value="world">世界</option></select></div>
                <div id="ws-cm-fields" class="ws-cm-fields"></div>
                <button class="ws-setbtn" id="ws-cm-addfield" style="margin-top:4px;width:100%;font-size:11px">＋ 给这个模块加字段</button>
                <button class="ws-setbtn" id="ws-cm-create" style="margin-top:4px;width:100%;background:color-mix(in srgb, var(--ws-accent,#7c5cff) 30%, transparent)">✅ 创建模块</button>`;
            if (cmList.length) {
                html += `<div class="ws-set-label" style="font-size:11px;color:#8a85a8;margin-top:6px">已有自定义模块：</div>`;
                for (const cm of cmList) {
                    const fcount = (cm.fields || []).length;
                    html += `<div class="ws-cf-row"><span style="flex:1;font-size:11.5px">${cm.icon || '📌'} ${esc(cm.name || cm.id)}（${fcount}字段）</span><button class="ws-setbtn" data-cm-del="${esc(cm.id)}">✕</button></div>`;
                }
            }
            html += `<div class="ws-set-label" style="margin-top:10px">📋 自定义字段（添加到状态栏）</div>
                <div class="ws-set-label" style="font-size:11px;color:#8a85a8">快捷添加（点一下就加好）：</div>
                <div class="ws-cf-presets">`;
            for (const pf of PRESET_FIELDS) {
                const exists = cfs.some(f => f.path === pf.path);
                html += `<button class="ws-cf-preset" data-preset="${esc(pf.path)}" ${exists ? 'disabled' : ''} title="${esc(pf.desc)}">${pf.icon} ${esc(pf.name)}</button>`;
            }
            html += `</div>
                <div class="ws-set-label" style="font-size:11px;color:#8a85a8;margin-top:6px">已有字段：</div>`;
            for (let i = 0; i < cfs.length; i++) {
                const f = cfs[i];
                const loc = locOfPath(f.path);
                html += `<div class="ws-cf-row">
                    <input data-cf-name="${i}" value="${esc(f.label)}" placeholder="名字" style="flex:1.2">
                    <select data-cf-loc="${i}" title="放在哪一栏">
                        <option value="world" ${loc === 'world' ? 'selected' : ''}>世界</option>
                        <option value="player" ${loc === 'player' ? 'selected' : ''}>玩家</option>
                        <option value="other" ${loc === 'other' ? 'selected' : ''}>全局</option>
                    </select>
                    <select data-cf-type="${i}" title="什么样子">
                        <option value="text" ${f.type === 'text' ? 'selected' : ''}>文字</option>
                        <option value="num" ${f.type === 'num' ? 'selected' : ''}>数字</option>
                        <option value="bar" ${f.type === 'bar' ? 'selected' : ''}>进度条</option>
                        <option value="status" ${f.type === 'status' ? 'selected' : ''}>状态</option>
                    </select>
                    <button data-cf-del="${i}" class="ws-setbtn">✕</button>
                </div>`;
            }
            html += `<div class="ws-set-label" style="font-size:11px;color:#8a85a8;margin-top:6px">添加新字段：</div>
                <div class="ws-cf-row">
                    <input id="ws-cf-name" placeholder="名字（如：称号、宝物）" style="flex:1.2">
                    <select id="ws-cf-loc">
                        <option value="world">世界</option>
                        <option value="player">玩家</option>
                        <option value="other">全局</option>
                    </select>
                    <select id="ws-cf-type">
                        <option value="text">文字</option>
                        <option value="num">数字</option>
                        <option value="bar">进度条</option>
                        <option value="status">状态</option>
                    </select>
                    <button id="ws-cf-add" class="ws-setbtn">＋添加</button>
                </div>
            </div>`;
        }
        html += `</div>`;
    }

    // ===== Tab 4：存储 =====
    if (settingsTab === 'storage') {
        html += `<div class="ws-set-label" style="margin-top:8px">💾 存储管理 <span style="font-size:11px;color:#8a85a8">（localStorage 满会导致无法保存/改设置）</span></div>`;
        html += `<div id="ws-storage-info" style="font-size:11px;color:#8a85a8;margin-bottom:4px">统计中...</div>`;
        html += `<div class="ws-cf-row"><button class="ws-setbtn" id="ws-storage-migrate" style="flex:1">🚚 迁移全部图片到服务器</button><button class="ws-setbtn" id="ws-storage-clear" style="flex:1;background:rgba(255,80,80,0.25)">🗑️ 清理历史状态</button></div>`;
        html += `<div style="font-size:10.5px;color:#8a85a8;margin-top:4px">🚚 把所有历史聊天里的旧图搬进 ST 文件目录（data/default-user/files/）；🗑️ 删除所有旧聊天的状态缓存（当前聊天保留）。</div>`;
        html += `<div style="margin-top:8px;border-top:1px solid rgba(255,255,255,.08);padding-top:6px"><button class="ws-setbtn" id="ws-factory-reset" style="width:100%;background:rgba(255,80,80,0.35)">🗑️ 一键还原扩展初始状态（出厂重置：清空所有设置+状态+自定义）</button></div>`;
    }

    // ===== Tab 5：记忆（世界书驱动角色记忆） =====
    if (settingsTab === 'memory') {
        html += `<div class="ws-set-label" style="margin-top:8px">🧠 角色记忆 <span style="font-size:11px;color:#8a85a8">（世界书驱动，跨聊天保留）</span></div>`;
        html += `<div class="ws-cf-row"><button class="ws-setbtn" id="ws-mem-summarize" style="flex:1">📝 立即总结对话</button><button class="ws-setbtn" id="ws-mem-refresh" style="flex:1">🔄 刷新视图</button></div>`;
        html += `<div style="font-size:10.5px;color:#8a85a8;margin-top:4px">💡 LLM 输出记忆块（core/events）自动写入世界书；角色登场自动回忆。详细编辑：聊天设置 → 世界信息。</div>`;
        html += `<div id="ws-mem-view" style="margin-top:8px;max-height:420px;overflow-y:auto">读取中...</div>`;
    }

    // ===== Tab 5：更新记录（v4.5 用户需求：悬浮球播报一晃而过，设置里可查证） =====
    if (settingsTab === 'log') {
        html += `<div class="ws-set-label" style="margin-top:8px">📜 状态更新记录 <span style="font-size:11px;color:#8a85a8">（本聊天最近 ${UPDATE_LOG_MAX} 条，可查证）</span></div>`;
        if (!updateLog.length) {
            html += `<div style="font-size:11px;color:#8a85a8;margin-top:6px">暂无记录——LLM 输出状态块后这里会逐条显示（谁、什么变化、数值）</div>`;
        } else {
            html += `<div style="max-height:420px;overflow-y:auto;margin-top:6px">`;
            const fmtT = (ts) => {
                const d = new Date(ts);
                return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
            };
            for (let i = updateLog.length - 1; i >= 0; i--) {
                const lg = updateLog[i];
                html += `<div style="display:flex;gap:6px;align-items:baseline;padding:3px 0;border-bottom:1px dashed rgba(128,128,160,0.15);font-size:11px">
                    <span style="color:#8a85a8;flex-shrink:0">${fmtT(lg.ts)}</span>
                    <span style="color:var(--ws-accent,#7c5cff);flex-shrink:0">${esc(lg.who || '⚙️')}</span>
                    <span style="flex-shrink:0;opacity:0.7">${esc(lg.action || '')}</span>
                    <span style="flex:1;word-break:break-all">${esc(lg.detail || '')}</span>
                </div>`;
            }
            html += `</div>`;
        }
        html += `<div class="ws-cf-row" style="margin-top:6px"><button class="ws-setbtn" id="ws-log-clear" style="flex:1">🗑️ 清空记录</button></div>`;
    }

    html += `</div>`;
    return html;
}


/** 统计 localStorage 所有 key 大小（不只 statspanel 的——ST 自身数据也可能占满），更新存储管理面板显示 */
function refreshStorageInfo() {
    const el = document.getElementById('ws-storage-info');
    if (!el) return;
    try {
        let total = 0, wsTotal = 0;
        const rows = [];
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (!k) continue;
            const v = localStorage.getItem(k) || '';
            total += v.length;
            if (k.startsWith('statspanel_')) wsTotal += v.length;
            if (v.length > 50000) rows.push(`${k.slice(0, 36)}: ${(v.length / 1024).toFixed(1)}KB`);
        }
        const fmt = (bytes) => bytes >= 1024 * 1024 ? (bytes / 1024 / 1024).toFixed(2) + 'MB' : (bytes / 1024).toFixed(1) + 'KB';
        const used = fmt(total);
        const wsUsed = fmt(wsTotal);
        el.textContent = `localStorage 总占用 ${used} / 5MB（statspanel 占 ${wsUsed}）${rows.length ? '\n大key：\n' + rows.slice(0, 8).join('\n') : ''}`;
        el.style.whiteSpace = 'pre-line';
        // 接近满时标红提示
        el.style.color = total > 4.5 * 1024 * 1024 ? '#ff8a8a' : '#8a85a8';
    } catch (e) { el.textContent = '统计失败'; }
}

function bindSettingsEvents() {
    // ===== Tab 切换 =====
    document.querySelectorAll('#ws-panel [data-tab]').forEach(tab => {
        tab.onclick = () => {
            settingsTab = tab.dataset.tab;
            renderPanel();
        };
    });
    // ===== 折叠区展开/收起 =====
    document.querySelectorAll('#ws-panel [data-fold]').forEach(fold => {
        fold.onclick = () => {
            foldState[fold.dataset.fold] = !foldState[fold.dataset.fold];
            renderPanel();
        };
    });
    // ===== 外观事件 =====
    const ap = settings.appearance || {};
    // ===== v5.0 外观控件统一委托（data-ap 驱动：颜色/滑杆/重置/预设主题） =====
    const settingsView = document.querySelector('#ws-panel .ws-settings');
    if (settingsView) {
        // v6.5.2：设置界面控件——原生 title 悬浮提示迁移到 data-tip（由看板娘气泡解说替代，消灭浏览器默认 tooltip）
        settingsView.querySelectorAll('[title]').forEach(el => {
            if (!el.dataset.tip) el.dataset.tip = el.getAttribute('title');
            el.removeAttribute('title');
        });
        settingsView.addEventListener('input', (e) => {
            const t = e.target;
            const key = t.dataset?.ap;
            if (!key) return;
            const isRange = t.type === 'range';
            const val = t.type === 'checkbox' ? t.checked : (isRange ? (t.dataset.pct === '1' ? Number(t.value) / 100 : Number(t.value)) : t.value);
            setDeep(settings.appearance, key, val);
            saveSettings();
            applyAppearanceVars(document.getElementById('ws-panel'));   // 只刷 CSS 变量，不重建面板（保颜色选择器/滑杆手感）
            const valEl = settingsView.querySelector(`.ws-ap-val[data-for="${key}"]`);
            if (valEl) valEl.textContent = t.value + (t.dataset.unit || '');
        });
        settingsView.addEventListener('change', (e) => {
            const t = e.target;
            // v5.9：切换音效类型 → 立即试听
            if (t.dataset?.ap === 'clickSoundType') {
                playClickSound(settings.appearance?.clickSoundVol ?? 0.25, t.value);
            }
            // 数值条颜色写在 HTML 里：选择器关闭后才重渲（避免拖动时销毁选择器）
            if (t.dataset?.ap && (t.dataset.ap.startsWith('barColors.') || t.dataset.ap === 'accent')) renderPanel();
        });
        settingsView.addEventListener('click', (e) => {
            const rst = e.target.closest('.ws-ap-reset');
            if (rst) {
                setDeep(settings.appearance, rst.dataset.ap, null);   // 删自定义 → 回默认
                saveSettings();
                renderPanel();
                return;
            }
            const th = e.target.closest('[data-theme]');
            if (th) { applyThemePreset(th.dataset.theme); return; }
            if (e.target.closest('#ws-ap-reset-all')) {
                // v5.0.3：一键还原所有外观设置（全清 appearance 对象，默认值由代码兜底）
                settings.appearance = {};
                saveSettings();
                renderPanel();
            }
            if (e.target.closest('#ws-gen-reset')) {
                // v7.5：一键还原常规设置（基础三项 + 正文字数/音效/播报回默认）
                settings.worldType = 'auto';
                settings.playerGender = 'auto';
                settings.formatCheck = 'strict';
                const ap = settings.appearance = settings.appearance || {};
                for (const k of ['bodyLength', 'bodyLengthCustom', 'clickSound', 'clickSoundType', 'clickSoundVol', 'announceGroups', 'announcePerGroup', 'toggleTips']) {
                    delete ap[k];   // 删自定义 → 代码默认值兜底
                }
                foldState.apSound = false;
                foldState.apAnnounce = false;
                saveSettings();
                renderPanel();
            }
        });
    }
    // 快速换色
    document.querySelectorAll('#ws-panel [data-accent]').forEach(sw => {
        sw.onclick = () => {
            settings.appearance.accent = sw.dataset.accent;
            saveSettings();
            renderPanel();
        };
    });
    const bgEl = document.getElementById('ws-bg');
    if (bgEl) bgEl.onchange = async () => {
        console.warn('[WorldState] 选图触发 onchange');
        const f = bgEl.files[0];
        if (!f) { console.warn('[WorldState] 没有文件'); return; }
        console.warn('[WorldState] 图片:', f.name, (f.size / 1024).toFixed(1) + 'KB', f.type);
        try {
            const dataUrl = await compressImage(f, 720);
            console.warn('[WorldState] 压缩完成:', (dataUrl.length / 1024).toFixed(1) + 'KB');
            const url = await uploadImgToServer(dataUrl, imgFileName('pbg', 'panel'));
            console.warn('[WorldState] 上传结果:', url || 'null');
            if (!url) { alert('❌ 上传失败，图片可能过大'); return; }
            settings.appearance.bg = url;
            saveSettings();
            renderPanel();
            console.warn('[WorldState] 背景已设置 ✅');
            alert('✅ 背景已设置！点 ⚙️ 关闭设置即可看到效果');
        } catch (e) {
            console.warn('[WorldState] 背景设置出错:', e.message);
            alert('❌ 图片处理失败，换个图试试');
        }
    };
    const bgClear = document.getElementById('ws-bg-clear');
    if (bgClear) bgClear.onclick = () => { deleteServerFile(settings.appearance?.bg); settings.appearance.bg = null; saveSettings(); renderPanel(); };
    // 面板背景透明度滑杆：拖动时直接改面板背景色（不重建面板，保证可拖动）
    const bgOpEl = document.getElementById('ws-bg-opacity');
    if (bgOpEl) bgOpEl.oninput = () => {
        settings.appearance.bgOpacity = Number(bgOpEl.value) / 100;
        saveSettings();
        const v = document.getElementById('ws-bg-opacity-val');
        if (v) v.textContent = bgOpEl.value + '%';
        const panel = document.getElementById('ws-panel');
        if (panel && settings.appearance.bg) {
            if (settings.appearance.bg.startsWith('data:') || settings.appearance.bg.startsWith('/user/files/') || settings.appearance.bg.startsWith('/files/')) {
                // base64 或服务器 URL：原地改压暗渐变（不重建面板）
                const op = (Number(bgOpEl.value) / 100).toFixed(2);
                panel.style.setProperty('background-image', `linear-gradient(rgba(18, 16, 32, ${op}), rgba(18, 16, 32, ${op})), url(${settings.appearance.bg})`, 'important');
            } else {
                // IndexedDB key：重新读图应用新透明度
                loadImgAsync();
            }
        }
    };
    const modeSel = document.getElementById('ws-mode');
    if (modeSel) modeSel.onchange = () => {
        settings.appearance.mode = modeSel.value;
        saveSettings();
        renderPanel();
    };
    // ✍️ 正文字数预设按钮（v3 新功能）
    document.querySelectorAll('#ws-panel .ws-bodylen-preset').forEach(btn => {
        btn.onclick = () => {
            settings.appearance.bodyLength = btn.dataset.bl;
            saveSettings();
            renderPanel();
        };
    });
    const blc = document.getElementById('ws-bodylen-custom');
    if (blc) blc.oninput = () => {
        settings.appearance.bodyLength = 'custom';
        settings.appearance.bodyLengthCustom = Number(blc.value);
        saveSettings();
        const v = document.getElementById('ws-bodylen-custom-val');
        if (v) v.textContent = blc.value;
    };
    // v6.6：比例按钮——动态绑定（10 种比例 + 自由），存 panelRatio 持久化（缩放手柄按比例锁定）
    PANEL_RATIOS.forEach(ratio => {
        const btn = document.getElementById('ws-ratio-' + ratio.replace(':', '-'));
        if (btn) btn.onclick = () => {
            const panel = document.getElementById('ws-panel');
            settings.appearance.panelRatio = ratio;
            const w = panel ? panel.offsetWidth : 330;
            settings.appearance.w = w;
            const [rw, rh] = ratio.split(':').map(Number);
            settings.appearance.h = Math.round(w * rh / rw);
            saveSettings();
            renderPanel();
        };
    });
    const rfree = document.getElementById('ws-ratio-free');
    if (rfree) rfree.onclick = () => {
        const panel = document.getElementById('ws-panel');
        settings.appearance.panelRatio = 'free';
        settings.appearance.w = panel ? panel.offsetWidth : 330;
        settings.appearance.h = panel ? panel.offsetHeight : 480;
        saveSettings();
        renderPanel();
    };

    const closeBtn = document.getElementById('ws-setbtn');
    if (closeBtn) closeBtn.onclick = (e) => { e.stopPropagation(); settingsOpen = !settingsOpen; renderPanel(); };
    // 闹钟大小滑杆
    const tsEl = document.getElementById('ws-toggle-size');
    if (tsEl) tsEl.oninput = () => {
        settings.appearance.toggleSize = Number(tsEl.value);
        saveSettings();
        const t = document.getElementById('ws-toggle');
        if (t) { t.style.width = tsEl.value + 'px'; t.style.height = tsEl.value + 'px'; }
        const v = document.getElementById('ws-toggle-size-val');
        if (v) v.textContent = tsEl.value + 'px';
    };
    const st = document.getElementById('ws-worldtype');
    const g = document.getElementById('ws-gender');
    if (g) g.onchange = () => { settings.playerGender = g.value; saveSettings(); };
    // v7.3：格式校验开关
    const fc = document.getElementById('ws-formatcheck');
    if (fc) fc.onchange = () => { settings.formatCheck = fc.value; saveSettings(); };
    // v7.5.22：D20检定模式开关 + 默认DC
    const d20m = document.getElementById('ws-d20mode');
    if (d20m) d20m.onchange = () => {
        settings.d20 = settings.d20 || {};
        settings.d20.on = d20m.value === 'on';
        saveSettings();
        renderPanel();
    };
    const d20dc = document.getElementById('ws-d20dc');
    if (d20dc) d20dc.onchange = () => {
        settings.d20 = settings.d20 || {};
        const v = parseInt(d20dc.value, 10);
        if (Number.isFinite(v)) { settings.d20.defaultDC = Math.max(1, Math.min(30, v)); saveSettings(); }
    };
    if (st) st.onchange = () => {
        settings.worldType = st.value;
        saveSettings();
        // 世界类型变了：重建状态（世界/玩家/背包字段跟随新类型），保留 NPC
        loadState();
        renderPanel();
    };
    document.querySelectorAll('#ws-panel input[data-mod]').forEach(cb => {
        cb.onchange = () => {
            settings.modules[cb.dataset.mod] = cb.checked;
            saveSettings();
            // 模块开关变了：立即重建状态结构（补齐/清理字段），并展开顺序区让变化可见
            loadState();
            foldState.order = true;   // 自动展开模块顺序，看到新增/移除的模块
            renderPanel();
        };
    });
    // 自定义模块开关（data-cm-mod）
    document.querySelectorAll('#ws-panel input[data-cm-mod]').forEach(cb => {
        cb.onchange = () => {
            const cm = (settings.customModules || []).find(m => m.id === cb.dataset.cmMod);
            if (cm) {
                cm.on = cb.checked;
                saveSettings();
                loadState();
                foldState.order = true;
                renderPanel();
            }
        };
    });
    // v7.5 组级字段开关 chips（data-gmod/data-ggroup）
    document.querySelectorAll('#ws-panel [data-gmod]').forEach(btn => {
        btn.onclick = () => {
            const mk = btn.dataset.gmod, g = btn.dataset.ggroup;
            settings.fieldGroups = settings.fieldGroups || {};
            settings.fieldGroups[mk] = settings.fieldGroups[mk] || {};
            settings.fieldGroups[mk][g] = !(settings.fieldGroups[mk][g] !== false);   // 开→关(false)；关→开(true)
            saveSettings();
            renderPanel();
        };
    });
    // 自定义字段：编辑（名字/位置/类型）/删除/预设快捷/新增
    document.querySelectorAll('#ws-panel [data-cf-name]').forEach(el => {
        el.oninput = () => {
            const f = settings.customFields[Number(el.dataset.cfName)];
            if (f) { f.label = el.value; saveSettings(); }
        };
    });
    document.querySelectorAll('#ws-panel [data-cf-loc]').forEach(el => {
        el.onchange = () => {
            const f = settings.customFields[Number(el.dataset.cfLoc)];
            if (f) {
                const name = f.path.split('.').pop() || f.label;
                f.path = LOC_PREFIX[el.value] + name;
                saveSettings();
                renderPanel();
            }
        };
    });
    document.querySelectorAll('#ws-panel [data-cf-type]').forEach(el => {
        el.onchange = () => {
            const f = settings.customFields[Number(el.dataset.cfType)];
            if (f) { f.type = el.value; saveSettings(); }
        };
    });
    document.querySelectorAll('#ws-panel [data-cf-del]').forEach(el => {
        el.onclick = () => {
            const idx = Number(el.dataset.cfDel);
            settings.customFields.splice(idx, 1);
            saveSettings();
            renderPanel();
        };
    });
    document.querySelectorAll('#ws-panel [data-preset]').forEach(el => {
        el.onclick = () => {
            const pf = PRESET_FIELDS.find(x => x.path === el.dataset.preset);
            if (!pf) return;
            settings.customFields = settings.customFields || [];
            if (!settings.customFields.some(f => f.path === pf.path)) {
                settings.customFields.push({ ...pf });
                saveSettings();
                renderPanel();
            }
        };
    });
    // 一键配置
    document.querySelectorAll('#ws-panel [data-quick]').forEach(el => {
        el.onclick = () => {
            const qc = QUICK_CONFIGS[el.dataset.quick];
            if (!qc) return;
            const mods = {};
            for (const k of Object.keys(MODULES)) mods[k] = qc.mods.includes(k);
            settings.modules = mods;
            // v7.5.9：一键「全开」也开自定义模块（语义完整）；日常/亲密不动自定义模块
            if (el.dataset.quick === 'full') {
                for (const cm of settings.customModules || []) cm.on = true;
            }
            saveSettings();
            renderPanel();
        };
    });
    const addBtn = document.getElementById('ws-cf-add');
    if (addBtn) addBtn.onclick = () => {
        const name = document.getElementById('ws-cf-name')?.value?.trim();
        const loc = document.getElementById('ws-cf-loc')?.value || 'world';
        const type = document.getElementById('ws-cf-type')?.value || 'text';
        if (!name) return;
        settings.customFields = settings.customFields || [];
        settings.customFields.push({
            path: LOC_PREFIX[loc] + name,
            label: name,
            type,
            init: type === 'bar' ? 0 : (type === 'num' ? 0 : ''),
            max: 100,
        });
        saveSettings();
        renderPanel();
    };

    // ===== 模块与字段 v3 事件 =====
    // ① 模块顺序拖拽（分组整体拖动 + 模块项单独拖动微调，v4.9 恢复模块级拖拽）
    const orderEl = document.getElementById('ws-mod-order');
    if (orderEl) {
        let dragGroup = null;   // 被拖的分组元素
        let dragItem = null;    // 被拖的模块项元素
        orderEl.addEventListener('dragstart', (e) => {
            const handle = e.target.closest('.ws-mod-drag-handle');
            if (handle) {   // 模块项模式：从 ☰ 把手起拖，优先于组
                const item = handle.closest('.ws-mod-order-item');
                if (!item) return;
                dragItem = item;
                item.classList.add('ws-dragging');
                e.dataTransfer.effectAllowed = 'move';
                try { e.dataTransfer.setData('text/plain', item.dataset.modkey); } catch (err) { }
                return;
            }
            const grp = e.target.closest('.ws-mod-group');
            if (!grp) return;
            dragGroup = grp;
            grp.classList.add('ws-dragging');
            e.dataTransfer.effectAllowed = 'move';
            try { e.dataTransfer.setData('text/plain', grp.dataset.group); } catch (err) { }
        });
        orderEl.addEventListener('dragend', () => {
            if (dragGroup) { dragGroup.classList.remove('ws-dragging'); dragGroup = null; }
            if (dragItem) { dragItem.classList.remove('ws-dragging'); dragItem = null; }
        });
        orderEl.addEventListener('dragover', (e) => {
            e.preventDefault();   // 必须：允许 drop
            e.dataTransfer.dropEffect = 'move';
            // 只做 DOM 级视觉重排，不重建面板（重建会杀死拖拽）
            if (dragItem) {   // 模块项模式：拖到目标项前/后（组内+跨组均可）
                const targetItem = e.target.closest('.ws-mod-order-item');
                if (!targetItem || targetItem === dragItem) return;
                const rect = targetItem.getBoundingClientRect();
                const before = e.clientY < rect.top + rect.height / 2;
                if (before) {
                    if (targetItem.previousElementSibling !== dragItem) targetItem.parentElement.insertBefore(dragItem, targetItem);
                } else {
                    if (targetItem.nextElementSibling !== dragItem) targetItem.parentElement.insertBefore(dragItem, targetItem.nextElementSibling);
                }
                return;
            }
            const target = e.target.closest('.ws-mod-group');
            if (!target || !dragGroup || target === dragGroup) return;
            const rect = target.getBoundingClientRect();
            const before = e.clientY < rect.top + rect.height / 2;
            if (before) {
                if (target.previousElementSibling !== dragGroup) orderEl.insertBefore(dragGroup, target);
            } else {
                if (target.nextElementSibling !== dragGroup) orderEl.insertBefore(dragGroup, target.nextElementSibling);
            }
        });
        orderEl.addEventListener('drop', (e) => {
            e.preventDefault();
            if (!dragGroup && !dragItem) return;
            // 从 DOM 顺序读取最终顺序：组序 + 组内模块序
            const finalOrder = [];
            for (const grp of orderEl.querySelectorAll('.ws-mod-group')) {
                for (const item of grp.querySelectorAll('.ws-mod-order-item')) {
                    finalOrder.push(item.dataset.modkey);
                }
            }
            if (finalOrder.length) {
                settings.moduleOrder = finalOrder;
                saveSettings();
                renderPanel();   // 只在 drop 时重渲染
            }
            if (dragGroup) { dragGroup.classList.remove('ws-dragging'); dragGroup = null; }
            if (dragItem) { dragItem.classList.remove('ws-dragging'); dragItem = null; }
        });
    }
    const orderReset = document.getElementById('ws-mod-order-reset');
    if (orderReset) orderReset.onclick = () => { settings.moduleOrder = null; saveSettings(); renderPanel(); };

    // ② 模块字段编辑：选模块 → 渲染字段行（名字/描述/最小/最大/变动/✕）
    const feditMod = document.getElementById('ws-fedit-mod');
    const feditBody = document.getElementById('ws-fedit-body');
    function renderFieldEditRows(moduleKey, fields, prefix) {
        const rows = fields.map((f, i) => `
            <div class="ws-fedit-row" data-idx="${i}">
                <div class="ws-fedit-line1">
                    <input data-f-name="${i}" value="${esc(f.label || '')}" placeholder="名字（如：愧疚）" style="flex:1.2">
                    <input data-f-min="${i}" type="number" value="${f.min ?? 0}" placeholder="最小" style="width:52px" title="数值下限">
                    <input data-f-max="${i}" type="number" value="${f.max ?? 100}" placeholder="最大" style="width:52px" title="数值上限">
                    <input data-f-step="${i}" type="number" value="${f.step ?? 1}" placeholder="变动" style="width:52px" title="每次变动幅度">
                    <button class="ws-setbtn" data-f-del="${i}">✕</button>
                </div>
                <input data-f-desc="${i}" value="${esc(f.desc || '')}" placeholder="描述（可选，如：根据上下文当前角色对{{user}}产生）" style="width:100%;font-size:11px">
            </div>`).join('');
        return rows;
    }
    if (feditMod && feditBody) {
        /** 字段定义变更后：补齐已有 NPC 的新字段并持久化（旧值保留，不用 LLM 重新输出） */
        function syncNpcAfterFieldChange() {
            try {
                ensureNpcDefaults();   // 按当前定义补齐所有 NPC 字段
                saveState();           // 持久化
                renderPanel();
            } catch (e) {
                console.error('[WorldState] 字段变更同步失败:', e);
            }
        }
        feditMod.onchange = () => {
            const mk = feditMod.value;
            if (!mk) { feditBody.innerHTML = '<div class="ws-dim" style="font-size:11px">选一个模块开始编辑</div>'; return; }
            const defs = getModuleFieldDefs(mk);
            settings.fieldOverrides = settings.fieldOverrides || {};
            const cur = settings.fieldOverrides[mk] || defs;
            settings.fieldOverrides[mk] = cur;
            feditBody.innerHTML = `<div class="ws-fedit-wrap">${renderFieldEditRows(mk, cur)}</div>
                <button class="ws-setbtn" id="ws-fedit-add" style="margin-top:4px;width:100%;font-size:11px">＋ 添加字段</button>
                <button class="ws-setbtn" id="ws-fedit-done" style="margin-top:4px;width:100%;font-size:11px">✅ 保存字段</button>
                <button class="ws-setbtn" id="ws-fedit-reset" style="margin-top:4px;width:100%;font-size:11px">↺ 恢复默认字段</button>`;
            const wrap = feditBody.querySelector('.ws-fedit-wrap');
            wrap.querySelectorAll('input').forEach(inp => {
                inp.oninput = () => {
                    const i = Number(inp.dataset.fName ?? inp.dataset.fMin ?? inp.dataset.fMax ?? inp.dataset.fStep ?? inp.dataset.fDesc);
                    const f = cur[i];
                    if (!f) return;
                    if (inp.dataset.fName) f.label = inp.value;
                    else if (inp.dataset.fMin) f.min = inp.value === '' ? undefined : Number(inp.value);
                    else if (inp.dataset.fMax) f.max = inp.value === '' ? undefined : Number(inp.value);
                    else if (inp.dataset.fStep) f.step = inp.value === '' ? undefined : Number(inp.value);
                    else if (inp.dataset.fDesc) f.desc = inp.value;
                };
            });
            wrap.querySelectorAll('[data-f-del]').forEach(btn => {
                btn.onclick = () => {
                    cur.splice(Number(btn.dataset.fDel), 1);
                    settings.fieldOverrides[mk] = cur;
                    saveSettings();
                    syncNpcAfterFieldChange();
                };
            });
            const fadd = feditBody.querySelector('#ws-fedit-add');
            if (fadd) fadd.onclick = () => {
                cur.push({ key: 'field' + (cur.length + 1), label: '新字段', desc: '', min: 0, max: 100, step: 1, type: 'bar' });
                saveSettings();
                syncNpcAfterFieldChange();
            };
            const fdone = feditBody.querySelector('#ws-fedit-done');
            if (fdone) fdone.onclick = () => { saveSettings(); syncNpcAfterFieldChange(); alert('✅ 字段已保存，已同步到所有角色（旧值保留）'); };
            const freset = feditBody.querySelector('#ws-fedit-reset');
            if (freset) freset.onclick = () => {
                // 恢复内置默认字段定义
                delete settings.fieldOverrides[mk];
                saveSettings();
                const builtin = getModuleFieldDefs(mk);   // 现在读的是内置默认
                settings.fieldOverrides[mk] = JSON.parse(JSON.stringify(builtin));
                feditBody.innerHTML = `<div class="ws-fedit-wrap">${renderFieldEditRows(mk, builtin)}</div>
                    <button class="ws-setbtn" id="ws-fedit-add" style="margin-top:4px;width:100%;font-size:11px">＋ 添加字段</button>
                    <button class="ws-setbtn" id="ws-fedit-done" style="margin-top:4px;width:100%;font-size:11px">✅ 保存字段</button>
                    <button class="ws-setbtn" id="ws-fedit-reset" style="margin-top:4px;width:100%;font-size:11px">↺ 恢复默认字段</button>`;
                // 重新绑定（简单：重选模块）
                const sel = document.getElementById('ws-fedit-mod');
                if (sel) sel.value = '';
                syncNpcAfterFieldChange();
                alert('↺ 已恢复默认字段');
            };
        };
    }

    // ③ 新建自定义模块：字段列表 + 创建
    const cmFieldsEl = document.getElementById('ws-cm-fields');
    const cmDraft = [];   // 临时字段（未保存）
    const cmAddField = document.getElementById('ws-cm-addfield');
    function renderCmDraft() {
        if (!cmFieldsEl) return;
        cmFieldsEl.innerHTML = cmDraft.map((f, i) => `
            <div class="ws-fedit-row" data-idx="${i}">
                <div class="ws-fedit-line1">
                    <input data-cmf-name="${i}" value="${esc(f.label || '')}" placeholder="字段名（如：愧疚）" style="flex:1.2">
                    <select data-cmf-type="${i}" style="width:74px">
                        <option value="bar" ${f.type === 'bar' ? 'selected' : ''}>进度条</option>
                        <option value="num" ${f.type === 'num' ? 'selected' : ''}>数字</option>
                        <option value="text" ${f.type === 'text' ? 'selected' : ''}>文字</option>
                        <option value="status" ${f.type === 'status' ? 'selected' : ''}>状态</option>
                    </select>
                    <input data-cmf-min="${i}" type="number" value="${f.min ?? 0}" placeholder="最小" style="width:46px">
                    <input data-cmf-max="${i}" type="number" value="${f.max ?? 100}" placeholder="最大" style="width:46px">
                    <button class="ws-setbtn" data-cmf-del="${i}">✕</button>
                </div>
                <input data-cmf-desc="${i}" value="${esc(f.desc || '')}" placeholder="描述（可选）" style="width:100%;font-size:11px">
            </div>`).join('') || '<div class="ws-dim" style="font-size:11px">还没有字段，点下面按钮添加</div>';
        cmFieldsEl.querySelectorAll('input, select').forEach(el => {
            el.oninput = () => {
                const i = Number(el.dataset.cmfName ?? el.dataset.cmfMin ?? el.dataset.cmfMax ?? el.dataset.cmfDesc ?? el.dataset.cmfType);
                const f = cmDraft[i];
                if (!f) return;
                if (el.dataset.cmfName) f.label = el.value;
                else if (el.dataset.cmfMin) f.min = el.value === '' ? undefined : Number(el.value);
                else if (el.dataset.cmfMax) f.max = el.value === '' ? undefined : Number(el.value);
                else if (el.dataset.cmfDesc) f.desc = el.value;
                else if (el.dataset.cmfType) f.type = el.value;
            };
        });
        cmFieldsEl.querySelectorAll('[data-cmf-del]').forEach(btn => {
            btn.onclick = () => { cmDraft.splice(Number(btn.dataset.cmfDel), 1); renderCmDraft(); };
        });
    }
    if (cmAddField) cmAddField.onclick = () => { cmDraft.push({ label: '新字段', desc: '', min: 0, max: 100, step: 1, type: 'bar' }); renderCmDraft(); };
    const cmCreate = document.getElementById('ws-cm-create');
    if (cmCreate) cmCreate.onclick = () => {
        const name = document.getElementById('ws-cm-name')?.value?.trim();
        if (!name) { alert('请先填模块名'); return; }
        const icon = document.getElementById('ws-cm-icon')?.value?.trim() || '📌';
        const target = document.getElementById('ws-cm-target')?.value || 'npc';
        const fields = cmDraft.map((f, i) => ({
            key: 'f' + (i + 1),
            label: f.label || ('字段' + (i + 1)),
            desc: f.desc || '',
            min: typeof f.min === 'number' ? f.min : 0,
            max: typeof f.max === 'number' ? f.max : 100,
            step: f.step || 1,
            type: f.type || 'bar',
            init: f.type === 'bar' || f.type === 'num' ? 0 : (f.type === 'status' ? 'off' : ''),
        }));
        settings.customModules = settings.customModules || [];
        settings.customModules.push({ id: newCustomModuleId(), name, icon, target, on: true, fields });
        // 追加到模块顺序尾部
        if (Array.isArray(settings.moduleOrder)) {
            settings.moduleOrder.push(settings.customModules[settings.customModules.length - 1].id);
        }
        saveSettings();
        cmDraft.length = 0;
        // 新建模块后：补齐已有 NPC 的新模块字段并持久化（不用 LLM 重新输出）
        try {
            ensureNpcDefaults();
            saveState();
        } catch (e) { console.error('[WorldState] 新建模块同步失败:', e); }
        renderPanel();
        alert('✅ 模块已创建');
    };
    // 删除自定义模块
    document.querySelectorAll('[data-cm-del]').forEach(btn => {
        btn.onclick = () => {
            const id = btn.dataset.cmDel;
            settings.customModules = (settings.customModules || []).filter(m => m.id !== id);
            if (Array.isArray(settings.moduleOrder)) settings.moduleOrder = settings.moduleOrder.filter(m => m !== id);
            saveSettings();
            renderPanel();
        };
    });


    // ===== 存储管理事件 =====
    refreshStorageInfo();
    const migrateBtn = document.getElementById('ws-storage-migrate');
    if (migrateBtn) migrateBtn.onclick = () => {
        migrateBtn.disabled = true;
        migrateBtn.textContent = '⏳ 迁移中...';
        migrateAllLegacyStorage().then(moved => {
            if (moved) { trySaveStateDirect(); saveSettings(); }
            migrateBtn.textContent = moved ? `✅ 已迁移 ${'见控制台'} 张` : '✅ 没有可迁移的图';
            migrateBtn.disabled = false;
            refreshStorageInfo();
            renderPanel();
        });
    };
    const clearBtn = document.getElementById('ws-storage-clear');
    if (clearBtn) clearBtn.onclick = () => {
        if (!confirm('确定清理所有历史聊天的状态缓存？当前聊天保留。图片不会丢（已在服务器）。')) return;
        const cur = getCurrentChatId();
        let removed = 0;
        for (let i = localStorage.length - 1; i >= 0; i--) {
            const k = localStorage.key(i);
            if (k && k.startsWith(LS_PREFIX) && k !== LS_PREFIX + cur) {
                localStorage.removeItem(k);
                removed++;
            }
        }
        alert(`已清理 ${removed} 个历史状态缓存`);
        refreshStorageInfo();
        renderPanel();
    };
    // v7.5.2 出厂重置：清空所有设置 + 状态 + 自定义，回到初始状态
    const factoryBtn = document.getElementById('ws-factory-reset');
    if (factoryBtn) factoryBtn.onclick = () => {
        if (!confirm('确定还原扩展到初始状态？\n\n将清空：\n· 所有设置（外观/常规/模块开关/组开关/自定义字段/自定义模块）\n· 所有聊天的状态数据\n· 上传的图片（背景/头像）\n\n回到刚安装时的出厂默认。\n⚠️ 聊天记录本身不受影响，但状态栏从零开始。')) return;
        // 清 localStorage 所有 statspanel key（设置 + 各聊天状态 + IDB 标记）
        const keys = [];
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k && (k.startsWith(LS_PREFIX) || k.startsWith(LS_SETTINGS))) keys.push(k);
        }
        for (const k of keys) localStorage.removeItem(k);
        // 清 IndexedDB（状态库 + 图片库）——删库后刷新自动重建
        try { indexedDB.deleteDatabase('statspanel_images'); } catch (e) { console.warn('[WorldState] 删除 IndexedDB 失败', e); }
        // 刷新页面重新初始化 = 出厂状态
        location.reload();
    };

    // ===== 记忆管理事件 =====
    const memSummarizeBtn = document.getElementById('ws-mem-summarize');
    if (memSummarizeBtn) memSummarizeBtn.onclick = async () => {
        memSummarizeBtn.disabled = true;
        memSummarizeBtn.textContent = '⏳ 总结中...';
        try { await manualSummarize(); } catch (e) { console.error('[Memory] 手动总结失败:', e); }
        memSummarizeBtn.textContent = '✅ 完成';
        setTimeout(() => { memSummarizeBtn.textContent = '📝 立即总结对话'; memSummarizeBtn.disabled = false; }, 1500);
        const v = document.getElementById('ws-mem-view');
        if (v && typeof renderMemoryView === 'function') renderMemoryView(v);
    };
    const memRefreshBtn = document.getElementById('ws-mem-refresh');
    if (memRefreshBtn) memRefreshBtn.onclick = () => {
        const v = document.getElementById('ws-mem-view');
        if (v && typeof renderMemoryView === 'function') renderMemoryView(v);
    };
    const memView = document.getElementById('ws-mem-view');
    if (memView && typeof renderMemoryView === 'function') renderMemoryView(memView);
    // v4.5：清空更新记录
    const logClearBtn = document.getElementById('ws-log-clear');
    if (logClearBtn) logClearBtn.onclick = () => {
        updateLog = [];
        const chatId = getCurrentChatId();
        if (chatId) {
            try { localStorage.removeItem(LS_PREFIX + chatId + UPDATE_LOG_KEY); } catch (e) { }
        }
        renderPanel();
    };
}

// ============================================================
// 事件绑定（面板交互）
// ============================================================
function bindPanelEvents() {
    // 点击角色头像 → 头像选择器
    document.querySelectorAll('#ws-panel [data-npc-avatar-pick]').forEach(el => {
        el.onclick = (e) => { e.stopPropagation(); showAvatarPicker(el.dataset.npcAvatarPick, el); };
    });
    // ⛶ 玩家展开为独立卡片
    document.querySelectorAll('#ws-panel [data-player-detach]').forEach(el => {
        el.onclick = (e) => {
            e.stopPropagation();
            worldState._playerDetached = true;
            saveState();
            renderPanel();
        };
    });
    // ⛶ 展开为独立卡片
    document.querySelectorAll('#ws-panel [data-npc-detach]').forEach(el => {
        el.onclick = (e) => {
            e.stopPropagation();
            const key = el.dataset.npcDetach;
            if (worldState[key]) {
                worldState[key]._detached = true;
                worldState[key]._cardHidden = false;   // 清掉旧版隐藏标记
                saveState();
                renderPanel();
            }
        };
    });
    const setBtn = document.getElementById('ws-setbtn');
    if (setBtn) setBtn.onclick = (e) => { e.stopPropagation(); settingsOpen = !settingsOpen; renderPanel(); };

    document.querySelectorAll('#ws-panel .ws-ch[data-char]').forEach(el => {
        el.onclick = () => {
            const key = el.dataset.char;
            expandedChars[key] = !(expandedChars[key] !== false);
            renderPanel();
        };
    });
    document.querySelectorAll('#ws-panel .ws-ch[data-sec]').forEach(el => {
        el.onclick = () => {
            const key = el.dataset.sec;
            expandedSections[key] = !(expandedSections[key] !== false);
            renderPanel();
        };
    });
}

/** v6.1.1：JS 里设置背景图必须用绝对路径（相对路径 = 相对页面 URL → 404 → 看板娘空白消失） */
const TOGGLE_IDLE_URL = new URL('./assets/待机.png', import.meta.url).href;
const TOGGLE_RUN_URL = new URL('./assets/跑步.png', import.meta.url).href;

/** 待机帧动画（43帧，4列11行，行优先；实时读当前尺寸）——v6.1 支持与跑步动画互斥切换 */
function startSpriteAnim(btn) {
    if (!btn) return;
    clearInterval(btn._wsRunTimer); btn._wsRunTimer = null;   // 停跑步动画
    clearInterval(btn._wsAnimTimer); btn._wsAnimTimer = null;
    const sz = btn.offsetWidth || 168;
    // v6.1.2：切换瞬间同步设置 image+size+position（否则 80ms 内用旧动画的 size 显示 → 压扁/下沉/脚截断）
    btn.style.backgroundImage = `url("${TOGGLE_IDLE_URL}")`;
    btn.style.backgroundSize = (4 * sz) + 'px ' + (11 * sz) + 'px';
    btn.style.backgroundPosition = '0px 0px';
    let frame = 0;
    btn._wsAnimTimer = setInterval(() => {
        const s2 = btn.offsetWidth || 168;   // 实时读当前大小（滑杆调节立即生效）
        btn.style.backgroundSize = (4 * s2) + 'px ' + (11 * s2) + 'px';
        const row = Math.floor(frame / 4);
        const col = frame % 4;
        btn.style.backgroundPosition = `-${col * s2}px -${row * s2}px`;
        frame = (frame + 1) % 43;
    }, 110);
}

/** v6.1：跑步帧动画（31帧，4列8行；与待机互斥） */
function startRunAnim(btn) {
    if (!btn) return;
    clearInterval(btn._wsAnimTimer); btn._wsAnimTimer = null;   // 停待机动画
    clearInterval(btn._wsRunTimer); btn._wsRunTimer = null;
    const sz = btn.offsetWidth || 168;
    // v6.1.2：切换瞬间同步设置（见上）
    btn.style.backgroundImage = `url("${TOGGLE_RUN_URL}")`;
    btn.style.backgroundSize = (4 * sz) + 'px ' + (8 * sz) + 'px';
    btn.style.backgroundPosition = '0px 0px';
    let frame = 0;
    btn._wsRunTimer = setInterval(() => {
        const s2 = btn.offsetWidth || 168;
        btn.style.backgroundSize = (4 * s2) + 'px ' + (8 * s2) + 'px';
        const row = Math.floor(frame / 4);
        const col = frame % 4;
        btn.style.backgroundPosition = `-${col * s2}px -${row * s2}px`;
        frame = (frame + 1) % 31;
    }, 80);
}

// ============================================================
// v6.1 看板娘交互：左键说话 / 右键菜单 / 游荡模式 / 面向屏幕中心
// ============================================================
/** 吐槽库（按连续点击次数分级：普通 → 吐槽 → 暴走）；{name} = ST 用户名（用户：不该写死「用户」） */
const TOGGLE_TALKS = [
    { min: 1, max: 2, lines: ['嗯？叫我有事吗～', '怎么啦{name}～', '我在这里哦！', '盯——', '今天也要加油鸭～'] },
    { min: 3, max: 5, lines: ['别戳啦，再戳我要坏掉了…', '{name}是有多无聊啊喂', '手不酸吗？我都替你累', '再点我可要收费了哦', '戳戳戳，你是啄木鸟吗'] },
    { min: 6, max: 99, lines: ['住手！！再点我就咬你咯！(｀へ´)', '啊啊啊我的手指要冒烟了！', '你！到！底！想！干！嘛！', '我要报警了！（并没有电话）', '再点，再点我就离家出走！'] },
];
let toggleTalkCount = 0, toggleTalkResetTimer = null, lastTalkTime = 0;
let __wsLastName1 = null;   // 上次记录的 ST 用户名（PERSONA_CHANGED 时判断是否需要同步 player.name）

/** v7.1：ST 切换用户（用户设定管理）时同步玩家名——ST 会 emit PERSONA_CHANGED（personas.js setUserAvatar）。
 *  只覆盖「还是旧用户名/默认占位」的状态：LLM 剧情里改过的昵称（如「小宝贝」）不强制覆盖。
 *  同时更新头像缓存并重渲染面板。 */
function onPersonaChanged() {
    const newName = (name1 && name1.trim()) ? name1.trim() : '{{user}}';
    const cur = worldState?.player?.name;
    const isDefault = !cur || cur === '{{user}}' || cur === 'User' || cur === 'user' || cur === '玩家' || cur === __wsLastName1;
    if (worldState?.player && isDefault && cur !== newName) {
        worldState.player.name = newName;
        trySaveStateDirect();
    }
    __wsLastName1 = newName;
    // 头像：renderPanel 里读 user_avatar（ES module live binding，切用户后已是最新）
    renderPanel();
}

/** v6.2：当前玩家称呼——ST 用户名(name1)优先，其次状态栏玩家名，兜底「主人」 */
function playerDisplayName() {
    const n = (name1 && name1.trim()) || worldState.player?.name || '';
    return n || '主人';
}

/** 左键点击说话（v6.1：不再 toggle 面板——面板改右键菜单开关） */
function toggleTalk() {
    const btn = document.getElementById('ws-toggle');
    if (!btn) return;
    const now = Date.now();
    if (now - lastTalkTime < 500) return;   // 冷却防连发
    lastTalkTime = now;
    toggleTalkCount++;
    const tier = TOGGLE_TALKS.find(t => toggleTalkCount >= t.min && toggleTalkCount <= t.max) || TOGGLE_TALKS[TOGGLE_TALKS.length - 1];
    const text = tier.lines[Math.floor(Math.random() * tier.lines.length)].replaceAll('{name}', playerDisplayName());
    showTalkBubble(text);
    clearTimeout(toggleTalkResetTimer);
    toggleTalkResetTimer = setTimeout(() => { toggleTalkCount = 0; }, 3500);   // 3.5s 没点重置
}

/** v6.7：气泡跟随循环——看板娘游荡跑动时气泡贴着她走（rAF 每帧同步位置）
 *  M5.1 加固：跑动用 CSS transition（doWanderOnce left/top transition），部分浏览器 GPU 合成下
 *  getBoundingClientRect 读不到实时插值 → 同步看板娘的 transition 时长，气泡也平滑追目标位置
 *  v7.2 修正：给气泡设 transition = 每帧 rAF 重设 left → 气泡永远在追旧位置，滞后/飘动（用户实测）。
 *  正确做法 = 气泡不设 transition，rAF 每帧直贴当前位置（60fps 天然平滑）。 */
function attachBubbleFollow(bubble, toggle) {
    if (!bubble || !toggle) return;
    if (window.__wsBubbleFollow) { cancelAnimationFrame(window.__wsBubbleFollow); window.__wsBubbleFollow = null; }
    const position = () => {
        const r = toggle.getBoundingClientRect();
        if (!r || (r.left === 0 && r.top === 0 && !toggle.offsetWidth)) return;   // 不可见/未挂载跳过
        // v7.2：不抄看板娘 transition——气泡 left/bottom 直贴（防追尾滞后），
        // 但保留弹出/消失动画用的 opacity/transform transition（清空会把 show 动画也干掉）
        bubble.style.transition = 'opacity 0.25s, transform 0.25s cubic-bezier(0.22, 1, 0.36, 1)';
        bubble.style.left = (r.left + r.width / 2 - bubble.offsetWidth / 2) + 'px';
        bubble.style.bottom = (window.innerHeight - r.top + 14) + 'px';
    };
    const follow = () => { position(); window.__wsBubbleFollow = requestAnimationFrame(follow); };
    window.__wsBubbleFollow = requestAnimationFrame(follow);
    return position;
}
function stopBubbleFollow() {
    if (window.__wsBubbleFollow) { cancelAnimationFrame(window.__wsBubbleFollow); window.__wsBubbleFollow = null; }
}

/** 说话气泡（复用 ws-bubble 样式）v6.7：游荡时跟随看板娘 */
function showTalkBubble(text) {
    // v7.4.1：跳过报错气泡（格式错误提示一直存在，不被说话气泡顶掉）
    document.querySelectorAll('.ws-bubble:not(.ws-bubble-error)').forEach(b => b.remove());
    stopBubbleFollow();
    const toggle = document.getElementById('ws-toggle');
    if (!toggle) return;
    const bubble = document.createElement('div');
    bubble.className = 'ws-bubble';
    bubble.innerHTML = `<div class="ws-bubble-line">${esc(text)}</div>`;
    document.body.appendChild(bubble);
    attachBubbleFollow(bubble, toggle);
    requestAnimationFrame(() => bubble.classList.add('ws-bubble-show'));
    setTimeout(() => {
        bubble.classList.remove('ws-bubble-show');
        stopBubbleFollow();
        setTimeout(() => bubble.remove(), 400);
    }, 2600);
}

/** v7.3：格式错误气泡——看板娘弹红气泡告知 + 重新生成按钮（用户需求）。
 *  点击重新生成 → ST Generate('regenerate')（删最后一条AI消息重生成，快照回退自动恢复状态）。
 *  防重复：同一轮校验失败只弹一次（__wsLastFormatErr 记录本轮消息引用）。 */
let __wsLastFormatErr = null;
function showFormatErrorBubble(err) {
    // 防重复报警：同一消息引用不重复弹
    const lastMes = chat[chat.length - 1];
    if (lastMes && __wsLastFormatErr === lastMes) return;
    __wsLastFormatErr = lastMes;
    // 清旧气泡
    document.querySelectorAll('.ws-bubble').forEach(b => b.remove());
    stopBubbleFollow();
    const toggle = document.getElementById('ws-toggle');
    if (!toggle) return;
    const bubble = document.createElement('div');
    bubble.className = 'ws-bubble ws-bubble-error';
    const reasonLabel = ({
        'no-block': '没有状态块',
        'bad-json': 'JSON 格式错误',
        'bad-op': '未知操作键',
        'bad-inc': 'inc 值不是数字',
        'bad-del': 'del 格式错误',
        'bad-path': '路径格式错误',
        'bad-value': '字段值非法',
        'chain-leak': '思维链侧漏',
        'init-incomplete': '角色初始化不完整',
        'bad-check': '检定格式错误',
    })[err?.reason] || '格式错误';
    bubble.innerHTML = `
        <div class="ws-bubble-line ws-bubble-err-title">⚠️ 状态块${reasonLabel}！</div>
        <div class="ws-bubble-line ws-bubble-err-detail">${esc(err?.detail || '')}</div>
        <div class="ws-bubble-btns">
            <button class="ws-bubble-btn ws-bubble-btn-regen" type="button">🔄 重新生成</button>
            <button class="ws-bubble-btn ws-bubble-btn-dismiss" type="button">✕ 忽略</button>
        </div>`;
    document.body.appendChild(bubble);
    attachBubbleFollow(bubble, toggle);
    requestAnimationFrame(() => bubble.classList.add('ws-bubble-show'));
    // 按钮事件（气泡 pointer-events:none → 按钮单独开 auto）
    const regenBtn = bubble.querySelector('.ws-bubble-btn-regen');
    const dismissBtn = bubble.querySelector('.ws-bubble-btn-dismiss');
    if (regenBtn) regenBtn.onclick = () => {
        bubble.remove();
        stopBubbleFollow();
        __wsLastFormatErr = null;
        regenerateLastMessage();
    };
    if (dismissBtn) dismissBtn.onclick = () => {
        bubble.remove();
        stopBubbleFollow();
        __wsLastFormatErr = null;
    };
    // v7.4.1：报错气泡「一直存在」——不自动消失，等用户点按钮（用户：存在时间不够）
    // 只有用户点 重新生成/忽略 才收；新格式错误出现时由 showFormatErrorBubble 开头统一清旧
}

/** v7.5.19：强制字段缺失提示气泡——软提示（非报错）：格式合法但缺「每轮必更字段」时弹一下提醒。
 *  与 showFormatErrorBubble 的区别：不拦截、不重新生成按钮、自动消失——只是告诉用户这轮状态没更新全。
 *  防重复：同一消息引用只弹一次（__wsLastMandatoryHint）。 */
let __wsLastMandatoryHint = null;
function showMandatoryHintBubble(missing) {
    const lastMes = chat[chat.length - 1];
    if (lastMes && __wsLastMandatoryHint === lastMes) return;
    __wsLastMandatoryHint = lastMes;
    const toggle = document.getElementById('ws-toggle');
    if (!toggle) return;
    // 清旧普通气泡（跳过报错气泡——格式错误提示优先级更高）
    document.querySelectorAll('.ws-bubble:not(.ws-bubble-error)').forEach(b => b.remove());
    stopBubbleFollow();
    const bubble = document.createElement('div');
    bubble.className = 'ws-bubble';
    bubble.innerHTML = `
        <div class="ws-bubble-line">⚠️ 状态块缺字段：${esc(missing.join('、'))}</div>
        <div class="ws-bubble-line ws-bubble-err-detail">下轮请补全这些更新（时间/地点/在场角色属性）</div>`;
    document.body.appendChild(bubble);
    attachBubbleFollow(bubble, toggle);
    requestAnimationFrame(() => bubble.classList.add('ws-bubble-show'));
    setTimeout(() => {
        bubble.classList.remove('ws-bubble-show');
        stopBubbleFollow();
        setTimeout(() => bubble.remove(), 400);
    }, 4200);
}

/** v7.3：触发 ST 重新生成——优先模拟点击 ST 的重新生成按钮（走完整逻辑：删旧消息+重生成，快照回退自动恢复状态）
 *  Generate/regenerateGroup 未 import 到扩展作用域，直接调函数不可靠；按钮点击是最稳的入口 */
function regenerateLastMessage() {
    try {
        const btn = document.getElementById('option_regenerate');
        if (btn) {
            btn.click();
            return;
        }
        // 兜底：尝试直接调 ST 导出（若未来 import 了）
        if (typeof Generate === 'function') Generate('regenerate', {});
        else console.warn('[WorldState] 找不到重新生成入口');
    } catch (e) {
        console.error('[WorldState] 重新生成失败:', e);
    }
}

/** v6.1：右键菜单（开关面板 / 游荡模式） */
function showToggleMenu(x, y) {
    document.querySelectorAll('.ws-toggle-menu').forEach(m => m.remove());
    const menu = document.createElement('div');
    menu.className = 'ws-toggle-menu';
    menu.innerHTML = `
        <div class="ws-toggle-menu-item" data-act="panel">${panelVisible ? '🗕 关闭面板' : '📋 打开面板'}</div>
        <div class="ws-toggle-menu-item" data-act="wander">🏃 游荡模式 ${wanderOn ? ' ✅' : ''}</div>
        <div class="ws-toggle-menu-item" data-act="reset">🔄 回右下角</div>`;
    menu.style.left = Math.max(4, Math.min(x, window.innerWidth - 170)) + 'px';
    menu.style.top = Math.max(4, Math.min(y, window.innerHeight - 140)) + 'px';
    document.body.appendChild(menu);
    menu.querySelectorAll('[data-act]').forEach(item => {
        item.onclick = () => {
            const act = item.dataset.act;
            if (act === 'panel') togglePanel();
            else if (act === 'wander') {
                wanderOn = !wanderOn;
                settings.appearance.wanderMode = wanderOn;
                saveSettings();
                if (wanderOn) { startWander(); toggleTalkBubble('好耶，出去溜达溜达～'); }
                else { stopWander(); toggleTalkBubble('好啦好啦，我回来啦'); }
            } else if (act === 'reset') {
                const btn = document.getElementById('ws-toggle');
                if (btn) {
                    btn.style.transition = '';       // v6.1.3：先清移动动画（防 transition 干扰定位）
                    clearTimeout(btn._wsMoveTimer);  // 打断进行中的跑动（防回调残留）
                    btn.style.left = ''; btn.style.top = '';
                    btn.style.right = '18px'; btn.style.bottom = '90px';
                    settings.appearance.togglePos = null;
                    saveSettings();
                    startSpriteAnim(btn);            // 确保回待机动画（reset 时可能在跑步）
                    setFacing('center');
                    if (wanderOn) scheduleWander();  // 游荡开着 → 重新排程（下次从右下角起跑）
                }
            }
            menu.remove();
        };
    });
    setTimeout(() => {
        document.addEventListener('click', function h() { menu.remove(); document.removeEventListener('click', h); }, { once: true });
    }, 0);
}
function toggleTalkBubble(text) {
    showTalkBubble(text);
    clearTimeout(toggleTalkResetTimer);
    toggleTalkCount = 0;
}

/** v6.1：游荡模式——随机间隔跑动（跑步动画）后停下回待机 */
let wanderOn = false, wanderTimer = null;
function initWander() {
    wanderOn = !!settings.appearance?.wanderMode;
    if (wanderOn) { startWander(); console.log('[WorldState] 🏃 游荡模式已开启（设置记忆）'); }
}
function startWander() {
    if (wanderTimer) return;
    scheduleWander();
    console.log('[WorldState] 🏃 游荡模式开始');
}
function stopWander() {
    clearTimeout(wanderTimer); wanderTimer = null;
    const btn = document.getElementById('ws-toggle');
    if (btn) {
        btn.style.transition = '';
        clearTimeout(btn._wsMoveTimer);   // v6.1.3：打断进行中的跑动
        startSpriteAnim(btn);
        setFacing('center');
    }
    console.log('[WorldState] 🏃 游荡模式停止');
}
function scheduleWander() {
    clearTimeout(wanderTimer);
    wanderTimer = setTimeout(() => doWanderOnce(), 3000 + Math.random() * 6000);   // 3~9s 跑一次
}
function doWanderOnce() {
    const btn = document.getElementById('ws-toggle');
    if (!btn || !wanderOn) return;
    const sz = btn.offsetWidth || 168;
    const r0 = btn.getBoundingClientRect();
    const cx = r0.left + sz / 2, cy = r0.top + sz / 2;
    // 随机目标点（屏幕内留边）
    const tx = 24 + Math.random() * (window.innerWidth - sz - 48);
    const ty = 48 + Math.random() * (window.innerHeight - sz - 108);
    // 面向移动方向（往右 → 面向右翻转；往左 → 面向左原图）
    setFacing(tx + sz / 2 > cx ? 'right' : 'left');
    startRunAnim(btn);
    // 移动时长随距离（约 400px/s，限 0.8~2.6s）
    const dist = Math.hypot(tx - (r0.left), ty - r0.top);
    const dur = Math.max(0.8, Math.min(2.6, dist / 400));
    btn.style.left = tx + 'px';
    btn.style.top = ty + 'px';
    btn.style.right = 'auto';
    btn.style.bottom = 'auto';
    btn.style.transition = `left ${dur}s ease-in-out, top ${dur}s ease-in-out`;
    clearTimeout(btn._wsMoveTimer);
    btn._wsMoveTimer = setTimeout(() => {
        btn.style.transition = '';
        startSpriteAnim(btn);   // 停下回待机
        setFacing('center');    // 面向屏幕中心
        scheduleWander();
    }, dur * 1000 + 120);
}

/** v6.1：面向控制——图本身面向左；在屏幕中心左侧 → 面向右（scaleX 翻转），右侧 → 面向左 */
function setFacing(dir) {
    const btn = document.getElementById('ws-toggle');
    if (!btn) return;
    let faceRight;
    if (dir === 'center') {
        const r = btn.getBoundingClientRect();
        faceRight = (r.left + r.width / 2) < window.innerWidth / 2;   // 左半边 → 面向右（朝屏幕中心）
    } else {
        faceRight = dir === 'right';
    }
    btn.classList.toggle('ws-facing-right', faceRight);
}

/** 闹钟拖动（位置记忆） */
function makeToggleDraggable(btn) {
    if (!btn || btn.dataset.dragBound) return;
    btn.dataset.dragBound = '1';
    // 恢复记忆位置
    const tp = settings.appearance?.togglePos;
    if (tp && tp.x != null) {
        btn.style.left = tp.x + 'px';
        btn.style.top = tp.y + 'px';
        btn.style.right = 'auto';
        btn.style.bottom = 'auto';
    }
    let drag = null;
    btn.addEventListener('mousedown', e => {
        if (e.button !== 0) return;
        drag = { dx: e.clientX - btn.offsetLeft, dy: e.clientY - btn.offsetTop, moved: false };
        btn.style.transition = '';   // v6.1：拖动时清 transition（防游荡移动动画干扰）
        e.preventDefault();
    });
    document.addEventListener('mousemove', e => {
        if (!drag) return;
        const nx = Math.max(0, Math.min(window.innerWidth - btn.offsetWidth, e.clientX - drag.dx));
        const ny = Math.max(0, Math.min(window.innerHeight - btn.offsetHeight, e.clientY - drag.dy));
        if (Math.abs(nx - btn.offsetLeft) > 3 || Math.abs(ny - btn.offsetTop) > 3) drag.moved = true;
        if (drag.moved) {
            btn.style.left = nx + 'px';
            btn.style.top = ny + 'px';
            btn.style.right = 'auto';
            btn.style.bottom = 'auto';
        }
    });
    document.addEventListener('mouseup', () => {
        if (drag && drag.moved) {
            btn.dataset.dragged = '1';   // 标记：本次是拖动不是点击
            try {
                settings.appearance.togglePos = { x: btn.offsetLeft, y: btn.offsetTop };
                saveSettings();
            } catch (e) { /* ignore */ }
            setFacing('center');   // v6.1：拖完面向屏幕中心
        }
        drag = null;
    });
}

function togglePanel() {
    const panel = document.getElementById('ws-panel');
    const btn = document.getElementById('ws-toggle');
    if (!panel) return;
    panelVisible = !panelVisible;
    panel.classList.toggle('ws-open', panelVisible);
    if (btn) btn.classList.toggle('ws-active', panelVisible);
}

// ============================================================
// 初始化
// ============================================================
function initUI() {
    if (document.getElementById('ws-panel') && document.getElementById('ws-toggle')) return;
    if (!document.getElementById('ws-toggle')) createToggleButton();
    if (document.getElementById('ws-panel')) { renderPanel(); return; }

    const panel = document.createElement('div');
    panel.id = 'ws-panel';
    panel.className = 'ws-panel';
    panel.innerHTML = '<div class="ws-panel-inner"><div class="ws-dim">状态加载中…</div></div>';

    document.body.appendChild(panel);
    makePanelInteractive();   // v7.4.2：新面板需要绑定拖动/缩放（防重已内置）
    renderPanel();
}

/** v7.4.2：单独创建看板娘按钮（面板自愈用——按钮被 ST 重绘清掉时重建） */
function createToggleButton() {
    if (document.getElementById('ws-toggle')) return;
    const btn = document.createElement('div');
    btn.id = 'ws-toggle';
    btn.className = 'ws-toggle-btn';
    btn.title = '世界状态看板娘：左键说话 · 右键菜单（可拖动）';
    // v6.1：左键 → 说话；右键 → 菜单；拖动标记仍忽略点击
    btn.addEventListener('click', (e) => { if (btn.dataset.dragged === '1') { btn.dataset.dragged = '0'; return; } toggleTalk(); });
    btn.addEventListener('contextmenu', (e) => { e.preventDefault(); showToggleMenu(e.clientX, e.clientY); });
    // 应用保存的大小
    const tsz = settings.appearance?.toggleSize || 168;
    btn.style.width = tsz + 'px';
    btn.style.height = tsz + 'px';
    makeToggleDraggable(btn);
    startSpriteAnim(btn);
    setFacing('center');   // v6.1：初始面向屏幕中心
    initWander();          // v6.1：游荡模式（记忆恢复）
    document.body.appendChild(btn);
}

/** 面板拖动（顶部空白处）+ 右下角缩放 */
function makePanelInteractive() {
    const panel = document.getElementById('ws-panel');
    if (!panel || panel.dataset.interactiveBound) return;
    panel.dataset.interactiveBound = '1';   // v7.4.2：防重（面板自愈重建后重复绑定）

    // 拖动
    let drag = null;
    panel.addEventListener('mousedown', e => {
        if (e.target.closest('button, input, select, label, .ws-ch, .ws-cf-preset, .ws-resize, .ws-mod-order-item, .ws-mod-drag')) return;
        drag = { dx: e.clientX - panel.offsetLeft, dy: e.clientY - panel.offsetTop };
        e.preventDefault();
    });
    document.addEventListener('mousemove', e => {
        if (!drag) return;
        const x = Math.max(-panel.offsetWidth + 80, Math.min(window.innerWidth - 60, e.clientX - drag.dx));
        const y = Math.max(0, Math.min(window.innerHeight - 60, e.clientY - drag.dy));
        panel.style.left = x + 'px';
        panel.style.top = y + 'px';
        panel.style.right = 'auto';
        panel.style.bottom = 'auto';
        settings.appearance.x = x;
        settings.appearance.y = y;
    });
    document.addEventListener('mouseup', () => { if (drag) { drag = null; saveSettings(); } });

    // 缩放手柄（独立函数，renderPanel 后重新确保）
    ensureResizeHandle();
}

/** 缩放手柄（renderPanel 的 innerHTML 会清掉它，渲染后重新确保） */
/** split 模式：为每个角色渲染独立浮动卡片 */
/** 网格列数按条目数自适应：3个一排3列，4个两排2列，2个一排，避免残缺 */
function gridCols(n) {
    if (n <= 1) return '1fr';
    if (n === 2 || n === 4) return '1fr 1fr';
    return '1fr 1fr 1fr';   // 3 / 5+ 用三列（3 个一行整齐，5 个 3+2 不残缺）
}

/** 渲染后异步加载 IndexedDB 图片（data-imgkey / data-bgkey） */
async function loadImgAsync() {
    try {
        const els = document.querySelectorAll('#ws-panel img[data-imgkey], .ws-npc-card img[data-imgkey], #ws-panel[data-bgkey], .ws-npc-card[data-bgkey]');
        for (const el of els) {
            const k = el.dataset.imgkey || el.dataset.bgkey;
            if (!k) continue;
            const dataUrl = await IMG_DB.get(k);
            if (dataUrl) {
                if (el.dataset.imgkey) el.src = dataUrl;
                else if (el.classList.contains('ws-npc-card')) {
                    // 立绘背景：压暗跟随每张卡自己的设置（⚙️ → 立绘透明度）
                    const key = el.id.replace('ws-npc-card-', '');
                    const npc = worldState[key];
                    const bgOp = Math.min(1, Math.max(0, npc?._cardBgOpacity ?? 0.72));
                    el.style.setProperty('background-image', `linear-gradient(to bottom, rgba(18,16,32,${(bgOp * 0.85).toFixed(2)}) 0%, rgba(18,16,32,${bgOp.toFixed(2)}) 30%, rgba(18,16,32,${Math.min(1, bgOp + 0.18).toFixed(2)}) 100%), url(${dataUrl})`, 'important');
                    el.style.setProperty('background-size', 'cover', 'important');
                    el.style.setProperty('background-position', 'center', 'important');
                } else {
                    // 面板背景：压暗跟随设置滑块（面板背景透明度）
                    const bgOp = Math.min(1, Math.max(0, settings.appearance?.bgOpacity ?? 0.55));
                    el.style.setProperty('background-image', `linear-gradient(rgba(18,16,32,${bgOp.toFixed(2)}), rgba(18,16,32,${Math.min(1, bgOp + 0.2).toFixed(2)})), url(${dataUrl})`, 'important');
                    el.style.setProperty('background-size', 'cover', 'important');
                    el.style.setProperty('background-position', 'center', 'important');
                    el.style.setProperty('background-color', `rgba(18,16,32,${bgOp.toFixed(2)})`, 'important');
                }
            }
        }
    } catch (e) { /* 忽略 */ }
}

/** 玩家独立浮动卡（⛶ 展开） */
function renderDetachedPlayerCard(mods) {
    const colors = mergedColors();   // v5.0.3：split 卡也吃用户数值条色（原为硬编码默认=改了不生效）
    const card = document.getElementById('ws-player-card');
    if (!worldState._playerDetached) { if (card) card.remove(); return; }
    const player = worldState.player || {};
    const inv = worldState.inventory || {};
    const apP = settings.appearance || {};
    const uAvatar = apP.playerAvatar || ((user_avatar && user_avatar !== 'none') ? getThumbnailUrl('persona', user_avatar) : null);
    const wtKey = resolveWorldType();
    const showLevel = wtKey !== 'urban' && wtKey !== 'sci-fi';
    const goldLabel = (WORLD_TYPES[wtKey] || {}).goldLabel || '金币';
    let c = card;
    if (!c) {
        c = document.createElement('div');
        c.id = 'ws-player-card';
        c.className = 'ws-npc-card ws-player-card';
        document.body.appendChild(c);
        makeCardDraggable(c, 'player', { _pos: (worldState.player || {})._pos });
    }
    c.innerHTML = `<div class="ws-npc-card-head">
        <span class="ws-avatar-click">${uAvatar ? (isImgKey(uAvatar) ? `<img class="ws-avatar ws-avatar-sm" data-imgkey="${esc(uAvatar)}" src="" alt="">` : `<img class="ws-avatar ws-avatar-sm" src="${esc(uAvatar)}" alt="">`) : '🧙'}</span>
        <span class="ws-npc-name">⭐ ${esc(player.name || '玩家')}</span>
        <div class="ws-npc-card-actions">
            <button class="ws-npc-card-gear" data-player-gear="1" title="卡片设置">⚙️</button>
            <button class="ws-npc-card-x" data-player-attach="1" title="收回主面板">↩️</button>
        </div>
    </div>
    <div class="ws-npc-card-tags">
        ${player.cultivation ? `<span class="ws-tag">${esc(player.cultivation)}</span>` : ''}
        ${typeof player.level === 'number' && showLevel ? `<span class="ws-tag">Lv.${esc(player.level)}</span>` : ''}
        ${typeof player.fame === 'number' ? `<span class="ws-tag">名望 ${esc(player.fame)}</span>` : ''}
        ${player.period ? `<span class="ws-tag">经期:${esc(player.period)}</span>` : ''}
    </div>
    <div class="ws-npc-card-body">
        ${typeof player.realm_progress === 'number' ? barHtml('突破', player.realm_progress, 100, colors.progress) : ''}
        ${typeof player.hp === 'number' ? barHtml(fieldLabel('hp'), player.hp, player.hp_max || 100, colors.hp) : ''}
        ${typeof player.mp === 'number' ? barHtml(fieldLabel('mp'), player.mp, player.mp_max || 100, colors.mp) : ''}
        ${typeof player.stamina === 'number' && fieldOn('player_status', 'stamina') ? barHtml(fieldLabel('stamina'), player.stamina, 100, colors.hp) : ''}
        ${typeof player.energy === 'number' && fieldOn('player_status', 'energy') ? barHtml(fieldLabel('energy'), player.energy, 100, colors.progress) : ''}
        ${typeof player.satiety === 'number' && fieldOn('player_status', 'satiety') ? barHtml(fieldLabel('satiety'), player.satiety, 100, colors.hp) : ''}
        ${typeof player.fatigue === 'number' && fieldOn('player_status', 'fatigue') ? barHtml(fieldLabel('fatigue'), player.fatigue, 100, colors.mp) : ''}
        ${typeof player.money === 'number' ? `<div class="ws-gold">💰 ${esc(player.money)}</div>` : ''}
        ${typeof player.gold === 'number' ? `<div class="ws-gold">💰 ${esc(player.gold)}${player.gold_label ? ' ' + esc(player.gold_label) : ''}</div>` : ''}
        ${typeof player.threat === 'number' ? barHtml('威胁', player.threat, 100, colors.threat) : ''}
        ${mods.currency && worldState.currency && Object.keys(worldState.currency).length ? Object.entries(worldState.currency).map(([k, v]) => `<div class="ws-tag">🪙 ${esc(k)}:${esc(v)}</div>`).join('') : ''}
        ${mods.inventory ? `<div class="ws-card-sec">🎒 背包</div><div class="ws-inv">${Object.keys(inv).length === 0 ? '<span class="ws-dim">空空如也</span>' : Object.entries(inv).map(([k, v]) => `<div class="ws-item"><span class="ws-item-name">${esc(k)}</span><span class="ws-item-count">×${esc(v)}</span></div>`).join('')}</div>` : ''}
    </div>
    <div class="ws-resize"></div>`;
    applyAppearanceVarsTo(c);   // v5.0.2：玩家独立卡也要吃外观变量
    const x = c.querySelector('[data-player-attach]');
    if (x) x.onclick = (e) => { e.stopPropagation(); worldState._playerDetached = false; saveState(); renderPanel(); };
    const gear = c.querySelector('[data-player-gear]');
    if (gear) gear.onclick = (e) => { e.stopPropagation(); showNpcCardSettings('player', c); };
    const avC = c.querySelector('.ws-avatar-click');
    if (avC) avC.onclick = (e) => { e.stopPropagation(); showAvatarPicker('player', avC); };
    // 玩家卡立绘背景（和 NPC 卡统一：player._cardBg / _cardBgOpacity）
    const pBg = player._cardBg || null;
    if (pBg) {
        const pOp = Math.min(1, Math.max(0, player._cardBgOpacity ?? 0.72));
        if (pBg.startsWith('data:') || pBg.startsWith('/user/files/') || pBg.startsWith('/files/')) {
            c.style.backgroundImage = `linear-gradient(to bottom, rgba(18,16,32,${(pOp * 0.85).toFixed(2)}) 0%, rgba(18,16,32,${pOp.toFixed(2)}) 30%, rgba(18,16,32,${Math.min(1, pOp + 0.18).toFixed(2)}) 100%), url(${pBg})`;
            c.style.backgroundSize = 'cover';
            c.style.backgroundPosition = 'center';
        }
    }
    // 比例/尺寸应用（和 NPC 卡统一：player._ratio / _size）
    if (player._ratio === 'free') {
        c.style.width = (player._size?.w || 240) + 'px';
        c.style.height = player._size?.h ? player._size.h + 'px' : '';
    } else if (player._ratio) {
        const [rw, rh] = player._ratio.split(':').map(Number);
        if (rw && rh) {
            const w = player._size?.w || 240;
            c.style.width = w + 'px';
            c.style.height = Math.round(w * rh / rw) + 'px';
        }
    }
    ensureCardResizeHandle(c, { _ratio: player._ratio || null, _size: player._size || null });
    if (c.style.width) { } else { c.style.width = '240px'; c.style.height = ''; }
}

function renderDetachedCards(mods) {
    if (!mods) return;
    // v5.7：清理已收回（非 detached）的旧卡片元素——设置界面打开时也重渲，收回后不残留
    document.querySelectorAll('.ws-npc-card').forEach(card => {
        if (card.id === 'ws-player-card') return;   // 玩家卡由 renderDetachedPlayerCard 自己管
        const key = card.id.replace('ws-npc-card-', '');
        if (!worldState[key] || !worldState[key]._detached) card.remove();
    });
    renderDetachedPlayerCard(mods);   // 玩家独立卡（⛶ 展开时）
    const colors = mergedColors();   // v5.0.3：split 卡也吃用户数值条色（原为硬编码默认=改了不生效）
    const ch = characters?.[this_chid];
    for (const [key, npc] of Object.entries(worldState)) {
        if (!key.startsWith('npc_') || !npc || typeof npc !== 'object') continue;
        if (!npc._detached) continue;
        let card = document.getElementById('ws-npc-card-' + key);
        if (!card) {
            card = document.createElement('div');
            card.id = 'ws-npc-card-' + key;
            card.className = 'ws-npc-card';
            document.body.appendChild(card);
            makeCardDraggable(card, key, npc);
        }
        const name = npc.name || key.replace('npc_', '');
        const isMain = ch?.name && (ch.name === name || ch.name.includes(name) || name.includes(ch.name));
        const npcAvatar = npc.avatar || (isMain && ch?.avatar && ch.avatar !== 'none' ? getThumbnailUrl('avatar', ch.avatar) : null);
        const npcEmoji2 = npc.avatarEmoji || (npc.gender === '男' ? '👨' : '👩');
        const mood = npcVal(npc, 'pulse', 'mood', 'mood') ? (MOOD_EMOJI[npcVal(npc, 'pulse', 'mood', 'mood')] || '❔') : '';
        // 内容直接复用主面板角色卡排版（renderNpcCard forCard 模式：无外层/无 head，强制展开）
        card.innerHTML = `<div class="ws-npc-card-head">
            <span class="ws-avatar-click" data-npc-avatar-pick="${key}" title="点击换头像">${npcAvatar ? (!isImgKey(npcAvatar) ? `<img class="ws-avatar ws-avatar-sm" src="${esc(npcAvatar)}" alt="">` : `<img class="ws-avatar ws-avatar-sm" data-imgkey="${esc(npcAvatar)}" src="" alt="">`) : npcEmoji2}</span>
            <span class="ws-npc-name">${isMain ? '⭐' : ''}${esc(name)}</span>
            <span class="ws-npc-card-mood">${mood}</span>
            <div class="ws-npc-card-actions">
                <button class="ws-npc-card-gear" data-npc-gear="${key}" title="卡片设置">⚙️</button>
                <button class="ws-npc-card-x" data-npc-attach="${key}" title="收回主面板">↩️</button>
            </div>
        </div>
        <div class="ws-npc-card-tags">
            ${npcVal(npc, 'dispositions', 'relationship', 'relationship') ? `<span class="ws-tag">${esc(npcVal(npc, 'dispositions', 'relationship', 'relationship'))}</span>` : ''}
            ${npc.race ? `<span class="ws-tag">${esc(npc.race)}</span>` : ''}
            ${npc.gender ? `<span class="ws-tag">${esc(npc.gender)}</span>` : ''}
            ${typeof npc.age === 'number' && npc.age > 0 ? `<span class="ws-tag">${esc(npc.age)}岁</span>` : ''}
        </div>
        <div class="ws-npc-card-body">${renderNpcCard(key, npc, colors, mods, true)}</div>
        <div class="ws-resize"></div>`;
        applyAppearanceVarsTo(card);   // v5.0.2：独立卡片也要吃外观变量（底色/文字色/字号），否则改了不生效

        // 头像点击 → 选择器
        const avClick = card.querySelector('.ws-avatar-click');
        if (avClick) avClick.onclick = (e) => { e.stopPropagation(); showAvatarPicker(key, avClick); };
        // ⚙️ 设置：弹设置浮层
        const gear = card.querySelector('[data-npc-gear="' + key + '"]');
        if (gear) gear.onclick = (e) => { e.stopPropagation(); showNpcCardSettings(key, card); };
        // ↩️ 收回主面板
        const x = card.querySelector('.ws-npc-card-x');
        if (x) x.onclick = (e) => { e.stopPropagation(); npc._detached = false; npc._cardHidden = false; saveState(); renderPanel(); };
        // 独立卡内 subsec 折叠（复用 expandedSections）
        card.querySelectorAll('.ws-ch[data-sec]').forEach(el => {
            el.onclick = (e) => {
                e.stopPropagation();
                const sec = el.dataset.sec;
                expandedSections[sec] = expandedSections[sec] === false ? true : false;
                renderPanel();
            };
        });

        // 立绘背景应用（压暗程度跟随每张卡的设置：⚙️ → 立绘透明度）
        const bgOp = Math.min(1, Math.max(0, npc._cardBgOpacity ?? 0.72));
        // 顶部渐变更浅（头部区域）、底部渐变更深（内容区可读），视觉上头部和背景融合
        const bgGrad = `linear-gradient(to bottom, rgba(18,16,32,${(bgOp * 0.85).toFixed(2)}) 0%, rgba(18,16,32,${bgOp.toFixed(2)}) 30%, rgba(18,16,32,${Math.min(1, bgOp + 0.18).toFixed(2)}) 100%), `;
        if (npc._cardBg) {
            if (npc._cardBg.startsWith('data:') || npc._cardBg.startsWith('/user/files/') || npc._cardBg.startsWith('/files/')) {
                // base64 或服务器 URL 直接当背景
                card.style.backgroundImage = bgGrad + `url(${npc._cardBg})`;
                card.style.backgroundSize = 'cover';
                card.style.backgroundPosition = 'center';
                card.removeAttribute('data-bgkey');
            } else {
                card.setAttribute('data-bgkey', npc._cardBg);
                card.style.backgroundImage = bgGrad;
                card.style.backgroundSize = 'cover';
                card.style.backgroundPosition = 'center';
            }
        } else {
            card.style.backgroundImage = '';
            card.removeAttribute('data-bgkey');
        }
        // 尺寸应用（_size 优先；无则按 _ratio 默认 9:16）
        if (npc._ratio === 'free') {
            // 自由：用 _size（无则高度自适应）
            card.style.width = (npc._size?.w || 220) + 'px';
            card.style.height = npc._size?.h ? npc._size.h + 'px' : '';
        } else if (npc._ratio) {
            // 有比例：按比例锁定（宽取 _size.w 或默认 220）
            const [rw, rh] = npc._ratio.split(':').map(Number);
            if (rw && rh) {
                const w = npc._size?.w || 220;
                card.style.width = w + 'px';
                card.style.height = Math.round(w * rh / rw) + 'px';
            }
        } else {
            // 默认 9:16（忽略历史自由尺寸）
            card.style.width = '220px';
            card.style.height = '391px';
        }
        ensureCardResizeHandle(card, npc);
    }
    // 清理已收回/不存在的角色卡片（含玩家卡）
    document.querySelectorAll('.ws-npc-card').forEach(card => {
        if (card.id === 'ws-player-card') return;   // 玩家卡由 renderDetachedPlayerCard 管理
        const key = card.id.replace('ws-npc-card-', '');
        if (!worldState[key] || !worldState[key]._detached || worldState[key]._cardHidden) card.remove();
    });
}

/** 独立卡片缩放（模块级缩放/拖动目标，document 监听只注册一次） */
let __rzTarget = null;
let __dragTarget = null;
window.__wsRzBound = false;
window.__wsDragBound = false;

function ensureCardResizeHandle(card, npc) {
    if (!card) return;
    let handle = card.querySelector('.ws-resize');
    if (!handle) {
        handle = document.createElement('div');
        handle.className = 'ws-resize';
        card.appendChild(handle);
    }
    if (handle.dataset.bound) return;   // 已绑定过，跳过
    handle.dataset.bound = '1';
    handle.addEventListener('mousedown', e => {
        __rzTarget = { card, npc, w: card.offsetWidth, h: card.offsetHeight, x: e.clientX, y: e.clientY };
        e.preventDefault();
        e.stopPropagation();
    });
    if (!window.__wsRzBound) {
        window.__wsRzBound = true;
        document.addEventListener('mousemove', e => {
            const t = __rzTarget;
            if (!t) return;
            const dx = e.clientX - t.x;
            const dy = e.clientY - t.y;
            if (t.npc._ratio && t.npc._ratio !== 'free') {
                // 比例锁定：取主导方向（横拖由宽算高，竖拖由高算宽），上下左右都能缩放
                const [rw, rh] = t.npc._ratio.split(':').map(Number);
                let w;
                if (Math.abs(dy * rw / rh) > Math.abs(dx)) {
                    const h = Math.max(140, t.h + dy);
                    w = Math.round(h * rw / rh);
                } else {
                    w = Math.max(180, t.w + dx);
                }
                const h = Math.round(w * rh / rw);
                t.card.style.width = w + 'px';
                t.card.style.height = h + 'px';
                t.npc._size = { w, h };
            } else {
                const w = Math.max(180, t.w + dx);
                const h = Math.max(140, t.h + dy);
                t.card.style.width = w + 'px';
                t.card.style.height = h + 'px';
                t.npc._ratio = 'free';   // 自由缩放标记（下次渲染保留尺寸）
                t.npc._size = { w, h };
            }
        });
        document.addEventListener('mouseup', () => {
            if (__rzTarget) { __rzTarget = null; saveState(); }
        });
    }
}

/** 分离卡片设置浮层（悬停 ⚙️ 弹出：换头像/立绘/隐藏） */
/** 头像选择器（emoji 预设 + 上传压缩 + 恢复默认，定位自适应） */
function showAvatarPicker(key, anchorEl) {
    closeAvatarPicker();
    if (!worldState[key]) return;
    const picker = document.createElement('div');
    picker.className = 'ws-avatar-picker';
    picker.innerHTML = `<div class="ws-avatar-picker-title">选择头像</div>`;
    // 上传（置顶，显眼）
    const up = document.createElement('label');
    up.className = 'ws-avatar-opt ws-avatar-wide ws-avatar-upload';
    up.textContent = '📁 上传图片（自定义头像）';
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = 'image/*';
    inp.style.display = 'none';
    inp.onchange = async () => {
        const f = inp.files[0];
        if (!f) return;
        closeAvatarPicker();
        try {
            const dataUrl = await compressImage(f, 128);
            const url = await uploadImgToServer(dataUrl, imgFileName('c', key));
            if (!url) { alert('❌ 上传失败，图片可能过大'); return; }
            if (key === 'player') {
                settings.appearance.playerAvatar = url;   // 玩家头像存 settings
                saveSettings();
            } else if (worldState[key]) {
                worldState[key].avatar = url;   // 存服务器 URL
                delete worldState[key].avatarEmoji;
                saveState();
            }
        } catch (e) {
            console.warn('[WorldState] 头像保存失败:', e.message);
            alert('❌ 图片处理失败，换个图试试');
        }
        renderPanel();
    };
    up.appendChild(inp);
    picker.appendChild(up);
    // emoji 预设
    const presets = ['👩', '👨', '👧', '👦', '👵', '🧑‍🦳', '🦊', '🐱', '🐰', '🐺', '🦌', '👸', '🧝‍♀️', '🧛‍♀️', '🧜‍♀️', '🧚‍♀️', '🐲', '🕊️'];
    const row = document.createElement('div');
    row.className = 'ws-avatar-grid';
    presets.forEach(e => {
        const b = document.createElement('button');
        b.className = 'ws-avatar-opt';
        b.textContent = e;
        b.title = '用这个形象';
        b.onclick = () => { worldState[key].avatar = null; worldState[key].avatarEmoji = e; saveState(); renderPanel(); closeAvatarPicker(); };
        row.appendChild(b);
    });
    picker.appendChild(row);
    // 清除
    const cl = document.createElement('button');
    cl.className = 'ws-avatar-opt ws-avatar-wide';
    cl.textContent = '✖ 恢复默认';
    cl.onclick = () => { delete worldState[key].avatar; delete worldState[key].avatarEmoji; saveState(); renderPanel(); closeAvatarPicker(); };
    picker.appendChild(cl);
    // 定位（自适应：底部放不下就往上弹）
    document.body.appendChild(picker);
    const r = anchorEl.getBoundingClientRect();
    const pw = picker.offsetWidth || 220;
    const ph = picker.offsetHeight || 280;
    picker.style.left = Math.max(4, Math.min(r.left, window.innerWidth - pw - 4)) + 'px';
    const topPos = r.bottom + 6 + ph > window.innerHeight ? Math.max(4, r.top - ph - 6) : r.bottom + 6;
    picker.style.top = topPos + 'px';
    setTimeout(() => {
        const h = (e) => {
            if (!e.target.closest('.ws-avatar-picker, .ws-card-settings')) {
                closeAvatarPicker();
                document.removeEventListener('mousedown', h);
            }
        };
        document.addEventListener('mousedown', h);
    }, 50);
}
function closeAvatarPicker() {
    document.querySelectorAll('.ws-avatar-picker').forEach(p => p.remove());
}

function showNpcCardSettings(key, card) {
    closeNpcCardSettings();
    const npc = worldState[key];
    if (!npc || !card) return;
    const pop = document.createElement('div');
    pop.className = 'ws-card-settings';
    const curRatio = npc._ratio || 'free';
    pop.innerHTML = `
        <div class="ws-card-settings-head">
            <span class="ws-card-settings-title">⚙️ 卡片设置</span>
            <button class="ws-card-settings-close" data-cs-close="${key}" title="关闭">✕</button>
        </div>
        <div class="ws-card-settings-sub">${esc(npc.name || key)}</div>
        <div class="ws-cs-group-title">🎨 外观</div>
        <div class="ws-cs-grid">
            <button class="ws-avatar-opt ws-cs-btn" data-cs-avatar="${key}">📷 换头像</button>
            <button class="ws-avatar-opt ws-cs-btn" data-cs-bg="${key}">🖼️ 立绘背景</button>
        </div>
        ${npc._cardBg ? `<button class="ws-avatar-opt ws-avatar-wide" data-cs-bgclear="${key}" style="margin-top:4px">✖ 清除立绘</button>
        <div class="ws-cs-opacity-row"><span class="ws-cs-opacity-label">立绘透明度</span><input type="range" class="ws-cs-opacity" data-cs-opacity="${key}" min="0" max="100" step="1" value="${Math.round((npc._cardBgOpacity ?? 0.72) * 100)}" style="flex:1;accent-color:var(--ws-accent,#7c5cff)"><span class="ws-cs-opacity-val" style="width:38px;text-align:right;font-size:11px">${Math.round((npc._cardBgOpacity ?? 0.72) * 100)}%</span></div>` : ''}
        <div class="ws-cs-group-title">📐 宽高比例</div>
        <div class="ws-cs-grid">
            <button class="ws-avatar-opt ws-cs-btn${curRatio === '9:16' ? ' ws-cs-btn-active' : ''}" data-cs-ratio="${key}" data-ratio="9:16">9:16 竖版</button>
            <button class="ws-avatar-opt ws-cs-btn${curRatio === '3:4' ? ' ws-cs-btn-active' : ''}" data-cs-ratio="${key}" data-ratio="3:4">3:4</button>
            <button class="ws-avatar-opt ws-cs-btn${curRatio === '1:1' ? ' ws-cs-btn-active' : ''}" data-cs-ratio="${key}" data-ratio="1:1">1:1 方</button>
            <button class="ws-avatar-opt ws-cs-btn${curRatio === '16:9' ? ' ws-cs-btn-active' : ''}" data-cs-ratio="${key}" data-ratio="16:9">16:9 横版</button>
        </div>
        <button class="ws-avatar-opt ws-avatar-wide${curRatio === 'free' ? ' ws-cs-btn-active' : ''}" data-cs-ratio="${key}" data-ratio="free" style="margin-top:4px">自由尺寸（拖动右下角）</button>
        <div class="ws-cs-group-title">🔧 操作</div>
        <button class="ws-avatar-opt ws-avatar-wide ws-cs-hide-btn" data-cs-hide="${key}">↩️ 收回主面板</button>
        <input type="file" accept="image/*" data-cs-bgfile="${key}" style="display:none">`;
    document.body.appendChild(pop);
    const r = card.getBoundingClientRect();
    pop.style.left = Math.max(4, Math.min(r.left, window.innerWidth - 240)) + 'px';
    pop.style.top = r.top + 'px';
    // 关闭
    const closeBtn = pop.querySelector('[data-cs-close]');
    if (closeBtn) closeBtn.onclick = (e) => { e.stopPropagation(); closeNpcCardSettings(); };
    // 换头像 → 打开头像选择器
    pop.querySelector('[data-cs-avatar]').onclick = (e) => { e.stopPropagation(); const av = card.querySelector('.ws-avatar-click'); showAvatarPicker(key, av || card); };
    // 立绘上传
    const bgFile = pop.querySelector('[data-cs-bgfile]');
    pop.querySelector('[data-cs-bg]').onclick = (e) => { e.stopPropagation(); bgFile.click(); };
    bgFile.onchange = async () => {
        const f = bgFile.files[0];
        if (!f) return;
        try {
            const dataUrl = await compressImage(f, 480);
            const url = await uploadImgToServer(dataUrl, imgFileName('b', key));
            if (!url) { alert('❌ 上传失败，图片可能过大'); return; }
            npc._cardBg = url;
            saveState();
            renderPanel();
        } catch (e) {
            alert('❌ 图片处理失败，换个图试试');
        }
    };
    const bgClear = pop.querySelector('[data-cs-bgclear]');
    if (bgClear) bgClear.onclick = (e) => { e.stopPropagation(); deleteServerFile(npc._cardBg); npc._cardBg = null; saveState(); renderPanel(); };
    pop.querySelectorAll('[data-cs-ratio]').forEach(btn => {
        btn.onclick = (e) => {
            e.stopPropagation();
            const r = btn.dataset.ratio;
            if (r === 'free') {
                npc._ratio = null;
                npc._size = null;
                card.style.width = '';
                card.style.height = '';
            } else {
                npc._ratio = r;
                npc._size = null;
                const cw = card.offsetWidth || 210;
                const [rw, rh] = r.split(':').map(Number);
                card.style.width = cw + 'px';
                card.style.height = Math.round(cw * rh / rw) + 'px';
                npc._size = { w: cw, h: Math.round(cw * rh / rw) };
            }
            saveState();
            renderPanel();
            // 重开浮层，让选中态高亮同步（玩家卡 id 是 ws-player-card）
            const fresh = key === 'player' ? document.getElementById('ws-player-card') : document.getElementById('ws-npc-card-' + key);
            if (fresh) showNpcCardSettings(key, fresh);
        };
    });
    pop.querySelector('[data-cs-hide]').onclick = (e) => {
        e.stopPropagation();
        if (key === 'player') { worldState._playerDetached = false; }
        else { npc._detached = false; npc._cardHidden = false; }
        saveState(); renderPanel();
    };
    // 立绘背景透明度滑杆：拖动时直接改卡片样式（不重建面板，保证可拖动）
    const opEl = pop.querySelector('[data-cs-opacity]');
    if (opEl) opEl.oninput = () => {
        const op = Number(opEl.value) / 100;
        npc._cardBgOpacity = op;
        saveState();
        const valEl = pop.querySelector('.ws-cs-opacity-val');
        if (valEl) valEl.textContent = opEl.value + '%';
        const c = key === 'player' ? document.getElementById('ws-player-card') : document.getElementById('ws-npc-card-' + key);
        if (c && npc._cardBg) {
            const bgOp = Math.min(1, Math.max(0, op));
            const bgGrad = `linear-gradient(to bottom, rgba(18,16,32,${(bgOp * 0.85).toFixed(2)}) 0%, rgba(18,16,32,${bgOp.toFixed(2)}) 30%, rgba(18,16,32,${Math.min(1, bgOp + 0.18).toFixed(2)}) 100%), `;
            if (npc._cardBg.startsWith('data:') || npc._cardBg.startsWith('/user/files/') || npc._cardBg.startsWith('/files/')) {
                // base64 或服务器 URL：原地换渐变
                c.style.backgroundImage = bgGrad + `url(${npc._cardBg})`;
            } else {
                // IndexedDB key：清掉旧背景让 loadImgAsync 重新读图应用新透明度
                c.removeAttribute('data-bgkey');
                c.setAttribute('data-bgkey', npc._cardBg);
                loadImgAsync();
            }
        }
    };
    setTimeout(() => {
        const h = (e) => {
            if (!e.target.closest('.ws-card-settings, .ws-avatar-picker')) {
                closeNpcCardSettings();
                document.removeEventListener('mousedown', h);
            }
        };
        document.addEventListener('mousedown', h);
    }, 50);
}
function closeNpcCardSettings() {
    document.querySelectorAll('.ws-card-settings').forEach(p => p.remove());
}

/** 分离卡片缩放 */
function makeCardResizable(card, npc) {
    const handle = document.createElement('div');
    handle.className = 'ws-resize';
    card.appendChild(handle);
    let rz = null;
    handle.addEventListener('mousedown', e => {
        rz = { w: card.offsetWidth, h: card.offsetHeight, x: e.clientX, y: e.clientY };
        e.preventDefault();
        e.stopPropagation();
    });
    document.addEventListener('mousemove', e => {
        if (!rz) return;
        const w = Math.max(180, rz.w + e.clientX - rz.x);
        const h = Math.max(140, rz.h + e.clientY - rz.y);
        card.style.width = w + 'px';
        card.style.height = h + 'px';
        npc._size = { w, h };
    });
    document.addEventListener('mouseup', () => { if (rz) { rz = null; saveState(); } });
}

/** 清理所有 split 卡片 */
function cleanupSplitCards() {
    document.querySelectorAll('.ws-npc-card').forEach(card => card.remove());
}

/** 独立卡片拖动 */
function makeCardDraggable(card, key, npc) {
    card.addEventListener('mousedown', e => {
        if (e.target.closest('.ws-npc-card-x, .ws-resize, .ws-avatar-click, .ws-npc-card-gear, button, input, select')) return;
        __dragTarget = { card, npc, dx: e.clientX - card.offsetLeft, dy: e.clientY - card.offsetTop };
        e.preventDefault();
    });
    if (!window.__wsDragBound) {
        window.__wsDragBound = true;
        document.addEventListener('mousemove', e => {
            const d = __dragTarget;
            if (!d) return;
            d.card.style.left = Math.max(0, Math.min(window.innerWidth - 120, e.clientX - d.dx)) + 'px';
            d.card.style.top = Math.max(0, Math.min(window.innerHeight - 80, e.clientY - d.dy)) + 'px';
            d.card.style.right = 'auto';
            d.card.style.bottom = 'auto';
            d.npc._pos = { x: d.card.offsetLeft, y: d.card.offsetTop };
        });
        document.addEventListener('mouseup', () => { if (__dragTarget) { __dragTarget = null; saveState(); } });
    }
    // 初始位置
    if (npc._pos) {
        card.style.left = npc._pos.x + 'px';
        card.style.top = npc._pos.y + 'px';
        card.style.right = 'auto';
        card.style.bottom = 'auto';
    } else {
        // 默认堆叠在主面板左侧
        card.style.right = '400px';
        card.style.bottom = '80px';
    }
}

function ensureResizeHandle() {
    const panel = document.getElementById('ws-panel');
    if (!panel || panel.querySelector('.ws-panel-resize')) return;
    const handle = document.createElement('div');
    handle.className = 'ws-resize ws-panel-resize';
    panel.appendChild(handle);
    let rz = null;
    handle.addEventListener('mousedown', e => {
        rz = { w: panel.offsetWidth, h: panel.offsetHeight, x: e.clientX, y: e.clientY };
        e.preventDefault();
        e.stopPropagation();
    });
    document.addEventListener('mousemove', e => {
        if (!rz) return;
        const ratio = settings.appearance?.panelRatio;
        if (ratio && ratio !== 'free') {
            // v6.6：比例锁定缩放（同独立卡逻辑）——宽主导，高按比例
            const [rw, rh] = ratio.split(':').map(Number);
            const w = Math.max(240, rz.w + e.clientX - rz.x);
            const h = Math.round(w * rh / rw);
            panel.style.width = w + 'px';
            panel.style.height = h + 'px';
            settings.appearance.w = w;
            settings.appearance.h = h;
        } else {
            const w = Math.max(240, rz.w + e.clientX - rz.x);
            const h = Math.max(180, rz.h + e.clientY - rz.y);
            panel.style.width = w + 'px';
            panel.style.height = h + 'px';
            settings.appearance.w = w;
            settings.appearance.h = h;
        }
    });
    document.addEventListener('mouseup', () => { if (rz) { rz = null; saveSettings(); } });
}

// ============================================================
// C-上下文剥离（2026-08-24 学自道渊正则）：
// 状态块 ```json {...} ``` 留在消息里 → 下一轮进上下文（污染+费token）。
// 内置一条 ST 全局正则（promptOnly+runOnEdit，placement=AI_OUTPUT）：
//   prompt 组装时把状态块从消息文本剥离（不进上下文），显示层不动（CSS 已隐藏）。
// 注册到 extension_settings.regex（幂等：按固定 id 检查，已存在不重复加）。
// ============================================================
const WS_STRIP_REGEX_ID = 'ws-stateblock-strip';

function ensureStateBlockStripRegex() {
    try {
        const list = extension_settings.regex || (extension_settings.regex = []);
        if (list.some(r => r && r.id === WS_STRIP_REGEX_ID)) return;   // 已注册（幂等）
        list.push({
            id: WS_STRIP_REGEX_ID,
            scriptName: '[WorldState] 上下文剥离状态块',
            disabled: false,
            runOnEdit: true,
            findRegex: '/```json\\s*(?=\\{\\s*"(?:set|inc|add|del|memory|summary)"|\\{\\s*\\}|\\[\\s*\\{)[\\s\\S]*?```/g',
            replaceString: '',
            trimStrings: [],
            placement: [2],
            substituteRegex: 0,
            minDepth: null,
            maxDepth: null,
            markdownOnly: false,
            promptOnly: true,
        });
        saveSettingsDebounced();
        console.warn('[WorldState] 🧹 已内置上下文剥离正则（状态块不再进上下文）');
    } catch (e) {
        console.warn('[WorldState] 上下文剥离正则注册失败（无害）:', e.message);
    }
}

/** 隐藏聊天里的状态块（替代角色卡正则：自动隐藏 ```json {set/inc/add/del/memory} 块 + JSONPatch 数组块） */
function hideStateBlocks(msgId) {
    try {
        const el = document.querySelector(`.mes[mesid="${msgId}"]`);
        if (!el) return;
        el.querySelectorAll('pre').forEach(pre => {
            const txt = (pre.textContent || '').trim();
            // 状态块+记忆块+总结块：有操作字段 或 空对象 {} 或 JSONPatch 数组块（LLM 无变化时输出）
            if (isStateBlockText(txt)) {
                pre.style.display = 'none';
            }
        });
    } catch (e) { }
}
function hideAllStateBlocks() {
    try {
        document.querySelectorAll('#chat .mes pre').forEach(pre => {
            const txt = (pre.textContent || '').trim();
            if (isStateBlockText(txt)) {
                pre.style.display = 'none';
            }
        });
    } catch (e) { }
}

// v7.5.3 流式输出即时隐藏：LLM 逐 token 输出状态块时（不完整 JSON），代码块会裸露在聊天里出戏——
// ST 流式只改 DOM 不 emit MESSAGE_UPDATED，扩展收不到事件，必须用 MutationObserver 盯 DOM。
// v7.5.5 重做（用户实测「疯狂闪烁」）：
//  ① display:none 会让消息高度随代码块显隐变化 → 滚动条跳动 → 对话框抖 → 改用 visibility:hidden（占位但不可见，零布局影响）
//  ② debounce 80ms 期间代码块可见（token 快时一直闪）→ 改同步处理 addedNodes：新 pre 一插入立刻藏，无可见窗口
//  ③ 宽松匹配：内容以 { 开头即藏（状态块协议强制以 { 开头）；生成结束 restoreAndRehideBlocks 恢复+严格重判，可逆无误藏
function setupStreamingBlockHider() {
    if (window.__wsBlockHider) return;
    const chatEl = document.getElementById('chat');
    if (!chatEl) return;
    window.__wsBlockHider = true;
    new MutationObserver((muts) => {
        for (const m of muts) {
            for (const node of m.addedNodes) {
                if (node.nodeType !== 1) continue;
                const pres = node.tagName === 'PRE' ? [node] : (node.querySelectorAll ? Array.from(node.querySelectorAll('pre')) : []);
                for (const pre of pres) {
                    const txt = (pre.textContent || '').trim();
                    // v7.5.11：加 ws-streaming class（CSS 内容透明+压高+覆盖「⏳ 状态更新中…」），不再 visibility:hidden 留大空白
                    // v7.5.21 A-JSONPatch：数组块 [ 开头同样宽松隐藏（生成结束 restoreAndRehideBlocks 严格重判）
                    if (txt.startsWith('{') || txt.startsWith('[')) {
                        pre.classList.add('ws-streaming');
                        // v7.5.13：同一条消息内多个状态块（协议输出状态/记忆/总结三个 JSON 块）——
                        // CSS 兄弟选择器在 ST 渲染结构下不可靠，直接 JS 内联隐藏后续块，只留第一个提示条
                        const mesEl = pre.closest('.mes');
                        if (mesEl) {
                            const allStreaming = mesEl.querySelectorAll('pre.ws-streaming');
                            if (allStreaming.length > 1) {
                                for (let i = 1; i < allStreaming.length; i++) allStreaming[i].style.display = 'none';
                            }
                        }
                    }
                }
            }
        }
    }).observe(chatEl, { childList: true, subtree: true });
}
/** 生成结束：恢复所有 pre 显示（放走流式宽松误藏的剧情代码块），再按严格规则重藏状态块 */
function restoreAndRehideBlocks() {
    try {
        document.querySelectorAll('#chat .mes pre').forEach(pre => {
            pre.style.display = '';
            pre.style.visibility = '';
            pre.classList.remove('ws-streaming');
        });
        hideAllStateBlocks();
    } catch (e) { }
}

/** v5.1.1：ST 遮挡守卫——角色管理右侧抽屉(#right-nav-panel，closedDrawer↔openDrawer class 切换)
 * + 高级定义弹窗(#character_popup，.open+display:flex)。任一打开 → 隐藏主面板+悬浮球；全关 → 恢复。 */
function setupCharManagerHider() {
    try {
        if (window.__wsCharHider) return;
        window.__wsCharHider = true;
        const check = () => {
            const nav = document.getElementById('right-nav-panel');
            const popup = document.getElementById('character_popup');
            const navOpen = !!nav && !nav.classList.contains('closedDrawer');
            // v7.4.9 修复：ST 点叉(#character_cross)关闭高级定义只做 opacity 动画+display:none，从不 removeClass('open')——
            // 旧判定 class.contains('open') 恒 true → 面板永远不恢复（用户实测：开高级定义再关，主面板消失必须刷新）
            // 现在：class open 且 display 实际可见才算打开
            const popupOpen = !!popup && popup.classList.contains('open') && getComputedStyle(popup).display !== 'none';
            const open = navOpen || popupOpen;
            const panel = document.getElementById('ws-panel');
            // v5.1.2：只藏主面板——悬浮球是看板娘，永远不藏（用户钦点）
            if (panel) panel.style.display = open ? 'none' : '';
        };
        for (const id of ['right-nav-panel', 'character_popup']) {
            const t = document.getElementById(id);
            if (!t) continue;
            const mo = new MutationObserver(check);
            mo.observe(t, { attributes: true, attributeFilter: ['class', 'style'] });
        }
        check();   // 万一在打开状态下加载，立即隐藏一次
        console.log('[WorldState] 🎭 遮挡守卫已挂载（角色管理抽屉/高级定义弹窗→自动藏面板）');
    } catch (e) {
        console.warn('[WorldState] 遮挡守卫挂载失败（无害）:', e);
    }
}

/** v5.9：音效库——6 种 Web Audio 合成音（零素材依赖） */
const CLICK_SOUNDS = {
    click:   { type: 'square',   from: 1800, to: 600,  dur: 0.07,  gain: 0.25, name: '咔哒' },
    pop:     { type: 'sine',     from: 900,  to: 250,  dur: 0.13,  gain: 0.30, name: '气泡' },
    tick:    { type: 'triangle', from: 2200, to: 700,  dur: 0.045, gain: 0.20, name: '轻响' },
    blip:    { type: 'sine',     from: 1400, to: 1400, dur: 0.09,  gain: 0.25, name: '电子', double: true },
    soft:    { type: 'sine',     from: 700,  to: 200,  dur: 0.16,  gain: 0.20, name: '柔和' },
    zap:     { type: 'sawtooth', from: 300,  to: 1800, dur: 0.09,  gain: 0.18, name: '电流' },
};
const CLICK_SOUND_LABELS = Object.fromEntries(Object.entries(CLICK_SOUNDS).map(([k, v]) => [k, v.name + ' ' + (k === 'click' ? '（默认）' : '')]));

/** v5.9：点击音效——按名字合成（默认咔哒；vol 0~0.5） */
function playClickSound(vol = 0.25, name = 'click') {
    try {
        const s = CLICK_SOUNDS[name] || CLICK_SOUNDS.click;
        if (!window.__wsClickCtx) window.__wsClickCtx = new (window.AudioContext || window.webkitAudioContext)();
        const ctx = window.__wsClickCtx;
        if (ctx.state === 'suspended') ctx.resume();
        const t = ctx.currentTime;
        const g = Math.max(0, Math.min(0.5, vol)) * (s.gain / CLICK_SOUNDS.click.gain);   // 相对默认档缩放
        const make = (freq, dur) => {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = s.type;
            osc.frequency.setValueAtTime(freq, t);
            osc.frequency.exponentialRampToValueAtTime(Math.max(50, s.to * freq / s.from), t + dur);
            gain.gain.setValueAtTime(Math.min(0.5, g), t);
            gain.gain.exponentialRampToValueAtTime(0.001, t + dur);
            osc.connect(gain).connect(ctx.destination);
            osc.start(t);
            osc.stop(t + dur + 0.02);
        };
        make(s.from, s.dur);
        if (s.double) setTimeout(() => { try { make(s.from * 0.55, s.dur * 0.8); } catch (e) { } }, 55);   // 电子音双响（延迟泛音）
    } catch (e) { /* 无音频设备/被禁用时静默 */ }
}

/** v5.8.1：全局点击音效委托（主面板 + 独立卡片 + 看板娘）
 * ⚠️ 必须用捕获阶段（capture:true）：主面板按钮/折叠头 onclick 会立刻 renderPanel 重建
 * innerHTML → 点击元素被销毁 → 冒泡阶段中断到不了 document（用户实测只有看板娘响） */
function setupClickSound() {
    if (window.__wsClickSoundBound) return;
    window.__wsClickSoundBound = true;
    document.addEventListener('click', (e) => {
        const ap = settings.appearance || {};
        if (ap.clickSound === false) return;
        if (e.target.closest('#ws-panel button, #ws-panel select, #ws-panel .ws-ch, #ws-panel .ws-fold-head, #ws-toggle, .ws-npc-card button, .ws-npc-card .ws-ch, .ws-npc-card .ws-avatar-click')) {
            playClickSound(ap.clickSoundVol ?? 0.25, ap.clickSoundType || 'click');
        }
    }, true);
}

/** v6.5：看板娘 hover 解说——鼠标指着面板元素，她冒气泡评价/吐槽/说明（用户：面板功能没说明不有趣） */
let __wsHoverEl = null, __wsHoverLast = 0;
function setupToggleHoverTips() {
    if (window.__wsHoverTips) return;
    window.__wsHoverTips = true;
    document.addEventListener('mouseover', (e) => {
        const ap = settings.appearance || {};
        if (ap.toggleTips === false) return;   // 设置开关
        const el = e.target.closest('#ws-panel .ws-bar-row, #ws-panel .ws-worldbar, #ws-panel .ws-npc, #ws-panel .ws-pname, #ws-panel .ws-ch, #ws-panel .ws-card-title, #ws-panel .ws-subsec-title, #ws-panel .ws-setbtn, #ws-panel .ws-top-title, #ws-panel .ws-tag, #ws-panel .ws-item, #ws-panel .ws-npc-mood, #ws-panel .ws-card-sec, #ws-panel .ws-footer, #ws-panel .ws-dim, #ws-panel .ws-avatar, #ws-panel .ws-npc-detach, #ws-panel [data-tip], #ws-panel .ws-fold-head, .ws-npc-card .ws-npc-card-name, .ws-npc-card .ws-npc-card-gear, .ws-npc-card .ws-npc-card-x, .ws-npc-card .ws-avatar-click');
        if (!el || el === __wsHoverEl) return;   // 同一元素不重复（v6.5.2：冷却已去掉，指着新元素立刻说）
        __wsHoverEl = el;
        const tip = makeHoverTip(el);
        if (tip) showTalkBubble(tip);
    });
    // 鼠标离开面板/独立卡 → 重置当前元素（再次进入可重新触发）
    document.addEventListener('mouseleave', () => { __wsHoverEl = null; }, true);
}
function pickTip(list) { return list[Math.floor(Math.random() * list.length)]; }
function makeHoverTip(el) {
    try {
        // 设置控件说明（v6.5.2：原生 title 已迁移到 data-tip，由看板娘气泡说）
        const tipEl = el.closest('[data-tip]');
        if (tipEl) {
            const t = tipEl.dataset.tip || '';
            return pickTip([`${t}～`, `这个嘛……${t}`, `看好了：${t}`]);
        }
        // 设置折叠组
        if (el.classList.contains('ws-fold-head')) {
            const t = el.textContent?.trim()?.replace(/[▸▾]/g, '').slice(0, 12) || '';
            return pickTip([`这是${t}组，点一下收起/展开～`, `${t}的设置都在这里哦`]);
        }
        // 世界横幅（时间/地点/天气/季节/天数）
        const wb = el.closest('.ws-worldbar');
        if (wb) {
            const txt = wb.textContent?.trim()?.replace(/\s+/g, ' ') || '';
            return pickTip([
                `${txt}……嗯，这个世界在转呢`,
                '时间地点都在这行里，别迷路啦～',
                `现在是${txt}，该干嘛干嘛去～`,
                '世界状态……我盯着呢，你放心',
            ]);
        }
        // 数值条（好感/生命/魔力…）
        const barRow = el.closest('.ws-bar-row');
        if (barRow) {
            const label = barRow.querySelector('.ws-bar-label')?.textContent?.trim() || '';
            const val = barRow.querySelector('.ws-bar-val')?.textContent?.trim() || '';
            return pickTip([
                `${label} ${val}……这个数字挺有意思的呢`,
                `盯着${label}看干嘛，它又不会自己涨～`,
                `${label} ${val}？还行还行，不算丢人`,
                `${label}涨到${val}的话……嘿嘿，有戏！`,
            ]);
        }
        // 心情表情
        if (el.classList.contains('ws-npc-mood')) {
            return pickTip(['这个表情……是她的心情写照哦', '心情值，全写在脸上啦～', '嘿嘿，光看表情就知道她啥状态']);
        }
        // 小节标题（背包/自定义分区）
        if (el.classList.contains('ws-card-sec')) {
            const t = el.textContent?.trim()?.slice(0, 8) || '';
            return pickTip([`${t}分区，东西都收在这里～`, `这个${t}……嗯，没什么好藏的`]);
        }
        // 页脚
        if (el.classList.contains('ws-footer')) {
            return pickTip(['版本信息……我住的小角落', '这行字除了我没人看，你居然也看？']);
        }
        // 暗淡文字
        if (el.classList.contains('ws-dim')) {
            return pickTip(['暗淡的字……低调的真相', '这种小字，藏了不少细节呢']);
        }
        // 头像
        if (el.classList.contains('ws-avatar')) {
            return pickTip(['这头像……还行吧，比我差一点', '头像而已，本体最可爱！']);
        }
        // 展开为独立卡按钮
        if (el.classList.contains('ws-npc-detach')) {
            return pickTip(['点一下把她变成独立卡片哦', '独立卡片模式，想拖哪拖哪～']);
        }
        // 独立卡按钮
        if (el.classList.contains('ws-npc-card-gear')) {
            return pickTip(['这是独立卡的设置，点开能调很多东西', '卡片设置，配色大小都在里面']);
        }
        if (el.classList.contains('ws-npc-card-x')) {
            return pickTip(['收回主面板，她就不在外面飘啦～', '点这个把她收回去']);
        }
        if (el.classList.contains('ws-avatar-click')) {
            return pickTip(['点击可以换头像哦', '头像不满意？点我换！']);
        }
        // 角色卡
        const npc = el.closest('.ws-npc');
        if (npc) {
            const name = npc.querySelector('.ws-npc-name')?.textContent?.trim() || '这位';
            const mood = npc.querySelector('.ws-npc-mood')?.textContent?.trim() || '';
            return pickTip([
                `${name}？唔……看起来是个有故事的角色`,
                `你在偷看${name}的数据吗？哼哼～`,
                `${name}还不知道你在看她的状态呢……${mood}`,
                `${name}？她/他的数据我可都记着呢～`,
            ]);
        }
        // 玩家名
        if (el.classList.contains('ws-pname')) {
            return pickTip([
                '又在看自己的数据啦～放心，你超棒的！',
                '你的面板很有趣哦，自恋狂～',
                '自己看自己，害羞不害羞呀～',
            ]);
        }
        // 折叠头（模块）
        if (el.classList.contains('ws-ch')) {
            const sec = el.dataset.sec || el.dataset.char || '';
            return pickTip([
                `这是${sec || '这个'}模块，点一下就能收起来～`,
                '点我试试？展开/收起很好玩的！',
                '这个区……藏着不少好东西呢',
            ]);
        }
        // 卡片标题（世界事件/势力/剧情/背包…）
        if (el.classList.contains('ws-card-title')) {
            const t = el.textContent?.trim()?.slice(0, 12) || '';
            return pickTip([`「${t}」区……看起来挺重要的`, `这里是${t}，数据都在里面哦`]);
        }
        // 子模块标题
        if (el.classList.contains('ws-subsec-title')) {
            return pickTip(['子模块哦，点开能看更多细节～', '这里面是细碎的小数据，别嫌烦']);
        }
        // 设置按钮
        if (el.classList.contains('ws-setbtn')) {
            return pickTip(['别乱调，小心把面板调坏了！(虽然我会修)', '想调什么？我帮你盯着～']);
        }
        // 顶部标题
        if (el.classList.contains('ws-top-title')) {
            return pickTip(['世界状态引擎……就是我住的地方啦～', '标题而已，别看了，看数据！']);
        }
        // 标签
        if (el.classList.contains('ws-tag')) {
            const t = el.textContent?.trim() || '';
            return pickTip([`${t}！这个小标签还挺帅的`, '标签标签，身份象征～']);
        }
        // 背包物品
        if (el.classList.contains('ws-item')) {
            const name = el.querySelector('.ws-item-name')?.textContent?.trim() || '东西';
            return pickTip([`${name}？我也想要一个～`, `背包里有${name}，不错嘛`]);
        }
        // 独立卡角色名
        if (el.classList.contains('ws-npc-card-name')) {
            const n = el.textContent?.trim() || '';
            return pickTip([`${n}的专属小卡，好看吧～`, `这是${n}的独立卡片，随便拖哦`]);
        }
        return null;
    } catch (e) { return null; }
}

function init() {
    // C-上下文剥离：内置 ST 正则，状态块不进上下文（学自道渊，幂等注册）
    ensureStateBlockStripRegex();
    // v6.5：看板娘 hover 解说
    setupToggleHoverTips();
    // v5.8：点击音效
    setupClickSound();
    // v5.1：ST 角色管理弹窗打开时自动隐藏主面板+悬浮球（用户：角色管理界面被面板挡住）
    setupCharManagerHider();
    // v4.10.4 静默 ST AutoComplete 空元素崩溃（ST 自身 bug：世界书编辑器重渲染后 getLayer()=null
    // 还读 getBoundingClientRect → Uncaught TypeError 刷屏×9。空守卫猴子补丁，元素没了就跳过）
    (async () => {
        try {
            const mod = await import('/scripts/autocomplete/AutoComplete.js');
            const AC = mod.AutoComplete;
            if (AC) {
                // v4.10.4 补丁：updateFloatingPosition（可能名字不匹配，保留无害）
                if (!AC.prototype.updateFloatingPosition.__wsPatched) {
                    const orig0 = AC.prototype.updateFloatingPosition;
                    AC.prototype.updateFloatingPosition = function (...args) {
                        try {
                            if (!this.textarea || typeof this.getLayer !== 'function' || !this.getLayer()) return;
                            return orig0.apply(this, args);
                        } catch (e) { /* 静默：元素已销毁 */ }
                    };
                    AC.prototype.updateFloatingPosition.__wsPatched = true;
                }
                // M3.2 补丁：updatePosition 顶层吞异常——getCursorPosition 里
                // observe(textarea.parentElement) 在编辑器重渲染后 parentElement=null → TypeError（用户 F12 报错）
                if (!AC.prototype.updatePosition.__wsPatched) {
                    const orig1 = AC.prototype.updatePosition;
                    AC.prototype.updatePosition = function (...args) {
                        try { return orig1.apply(this, args); } catch (e) { /* 静默：编辑器已销毁 */ }
                    };
                    AC.prototype.updatePosition.__wsPatched = true;
                    console.log('[WorldState] 🩹 ST AutoComplete 崩溃已静默（updatePosition 顶层补丁）');
                }
            }
        } catch (e) { console.warn('[WorldState] AutoComplete 补丁失败（无害）:', e); }
    })();
    // 启动自检：打印扩展加载状态（用户排查用）
    try {
        let lsOk = true;
        try { localStorage.setItem('__ws_test', '1'); localStorage.removeItem('__ws_test'); } catch (e) { lsOk = false; }
        console.warn('[WorldState] ✅ 扩展已加载 | localStorage:' + (lsOk ? '✅可读写' : '❌被禁用') + ' | keys:' + localStorage.length);
        // 打印所有 key 的大小（定位占用大户）
        let total = 0;
        const big = [];
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (!k) continue;
            const v = localStorage.getItem(k) || '';
            total += v.length;
            if (v.length > 20000) big.push(`    ${k.slice(0, 40)}: ${(v.length / 1024).toFixed(1)}KB`);
        }
        console.warn(`[WorldState] 存储详情 | 总占用 ${(total / 1024 / 1024).toFixed(2)}MB / 5MB${big.length ? '\n' + big.join('\n') : ' | 无大key'}`);
        console.warn('[WorldState] statspanel_settings 存在: ' + (localStorage.getItem('statspanel_settings') ? '✅' : '❌不存在(这就是设置全默认的原因)'));
    } catch (e) { console.warn('[WorldState] 自检异常:', e.message); }

    settings = loadSettings();
    initUI();
    makePanelInteractive();
    loadState();
    __wsLastName1 = (name1 && name1.trim()) ? name1.trim() : '{{user}}';   // v7.1：初始化记录基准，PERSONA_CHANGED 对比用
    renderPanel();
    // 渲染自检：面板和设置按钮是否存在（排查「存储管理啥都没有」）
    setTimeout(() => {
        try {
            console.warn('[WorldState] 渲染自检 | ws-toggle:' + (document.getElementById('ws-toggle') ? '✅' : '❌') + ' | ws-setbtn:' + (document.getElementById('ws-setbtn') ? '✅' : '❌') + ' | storage-info:' + (document.getElementById('ws-storage-info') ? '✅' : '❌'));
        } catch (e) { }
    }, 1500);
    // 全库清理：把 localStorage 所有历史聊天里的旧图片搬到服务器（localStorage 只留轻量文本）
    migrateAllLegacyStorage().then(moved => {
        if (moved) { trySaveStateDirect(); saveSettings(); }
        renderPanel();
    });

    eventSource.on(event_types.MESSAGE_RECEIVED, onMessageReceived);
    // M4.2：强记忆——用户消息走 USER_MESSAGE_RENDERED（MESSAGE_RECEIVED 不触发用户消息）
    eventSource.on(event_types.USER_MESSAGE_RENDERED, onUserMessageReceived);
    eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, (msgId) => { hideStateBlocks(msgId); renderPanel(); });
    eventSource.on(event_types.USER_MESSAGE_RENDERED, renderPanel);
    eventSource.on(event_types.CHAT_CHANGED, onChatChanged);
    eventSource.on(event_types.MESSAGE_DELETED, onMessageDeleted);   // v4.5：删消息→回退状态（regenerate）
    eventSource.on(event_types.MESSAGE_SWIPED, onSwiped);
    // v7.5.3 流式状态块即时隐藏：生成结束恢复+严格重判（放走流式误藏、重藏状态块）
    eventSource.on(event_types.GENERATION_ENDED, () => setTimeout(restoreAndRehideBlocks, 300));
    setupStreamingBlockHider();
    // v7.1：ST 切换用户（用户设定管理）→ 同步玩家名/头像（原 bug：只注册了消息类事件，PERSONA_CHANGED 没监听 → 主界面还是老用户）
    eventSource.on(event_types.PERSONA_CHANGED, onPersonaChanged);
    // v7.4.2：面板自愈保险——MutationObserver 盯 body 子节点，ws-panel/ws-toggle 被 ST 重绘删掉就自动重建（角色卡保存后主面板消失实测）
    {
        const watcher = new MutationObserver((muts) => {
            for (const m of muts) {
                // 只看移除的节点里有没有我们的元素（或 body 大规模重绘）
                for (const removed of m.removedNodes) {
                    if (removed.nodeType !== 1) continue;
                    if (removed.id === 'ws-panel' || removed.id === 'ws-toggle' ||
                        removed.querySelector?.('#ws-panel, #ws-toggle')) {
                        setTimeout(ensurePanelExists, 50);
                        return;
                    }
                }
            }
        });
        watcher.observe(document.body, { childList: true, subtree: false });
    }

    // 编辑模式状态块隐藏（v2.33）：编辑框保留完整原文（用户可查看），保存/取消后重新隐藏
    // ST 的 messageEditDone 和 messageEditCancel 都会重渲染消息 + emit MESSAGE_UPDATED，
    // 统一在这里重新隐藏状态块——显示层干净、存储层完整、查看途径保留
    eventSource.on(event_types.MESSAGE_UPDATED, (msgId) => {
        hideStateBlocks(msgId);
        renderPanel();
    });

    // 🧠 记忆引擎：提供给记忆引擎的 npc 名列表（动态 constant 活跃检测用）
    window.__wsGetNpcNames = () => {
        try {
            if (!worldState || typeof worldState !== 'object') return [];
            const names = [];
            for (const [k, v] of Object.entries(worldState)) {
                if (k.startsWith('npc_') && v && v.name && !isPlayerNpcPath(k)) names.push(String(v.name));
            }
            return names;
        } catch (e) { return []; }
    };
    // 🧠 记忆视图刷新回调（memory-engine 写入后触发）
    window.__wsRenderMem = () => {
        const v = document.getElementById('ws-mem-view');
        if (v && typeof renderMemoryView === 'function') renderMemoryView(v);
    };
    // 🧠 记忆引擎初始化（异步，不阻塞主流程；内部自己绑事件）
    initMemory().then(() => {
        const v = document.getElementById('ws-mem-view');
        if (v && typeof renderMemoryView === 'function') renderMemoryView(v);
    });
}

export function activate() {
    init();
}

export function onImport() {
    init();
}
