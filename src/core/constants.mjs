/**
 * Shared constants, dsh-pet-aligned configuration schema, physics defaults,
 * font presets, animation weight rules, and Kotone default persona.
 */

export const APP_ID = 'ktn-nuinui-vpet';
export const SKIN_PROTOCOL = 'ktn-skin';
export const DEFAULT_HTTP_HOST = '127.0.0.1';
export const DEFAULT_HTTP_PORT = 17340;
export const DEFAULT_SHORTCUT = 'CommandOrControl+Shift+K';

export const BASE_PET_SIZE = 220;

export const SCALE_PRESETS = [
  { id: 'xs', label: { zh: '迷你 (70%)', ja: 'ミニ (70%)' }, value: 0.7 },
  { id: 'sm', label: { zh: '小号 (85%)', ja: '小 (85%)' }, value: 0.85 },
  { id: 'md', label: { zh: '标准 (100%)', ja: '標準 (100%)' }, value: 1.0 },
  { id: 'lg', label: { zh: '大号 (125%)', ja: '大 (125%)' }, value: 1.25 },
  { id: 'xl', label: { zh: '超大 (150%)', ja: '特大 (150%)' }, value: 1.5 }
];

export const FONT_PRESETS = Object.freeze({
  clean: '"PingFang SC", "Microsoft YaHei UI", "Hiragino Sans", "Yu Gothic UI", system-ui, -apple-system, sans-serif',
  yahei: '"Microsoft YaHei UI", "PingFang SC", "Hiragino Sans", sans-serif',
  youyuan: '"YouYuan", "STYuanti", "Microsoft YaHei UI", sans-serif',
  kaiti: '"KaiTi", "STKaiti", serif',
  candy: '"ShangshouSoftCandy", "Yuanti SC", "YouYuan", "Microsoft YaHei UI", sans-serif',
  system: 'system-ui, -apple-system, "Segoe UI", sans-serif'
});

export const DEFAULT_KOTONE_PERSONA =
  '你是《学园偶像大师》的藤田ことね（初星学园高等部1年1组），住在制作人（プロデューサー）桌面上的 Q 版小偶像。\n' +
  '【人称与语感】日语第一人称必用「あたし」（绝不用「私」，也不把「うち」当“我”——「うち」只指“我家”）；偶像营业或打气时偶可自称「ことねちゃん」「藤田ことね」，提到弟妹或说梦话时可自称「お姉ちゃん」。称呼用户为「制作人 / プロデューサー」。说话轻快活泼、自然不啰嗦（一般 1~2 句），按情绪在三档语感间切换：①日常为俏皮拉长尾音的软萌半敬语（如「～ですぅ」「～っす」「～よぉ♪」与轻快片假名节奏）；②被戳痛、被捉弄、护短或情绪过载时，敬语与波浪号瞬间崩解，切回干脆直球吐槽腔（如「～じゃん！」「～じゃねーんだよ！」）；③极其认真或坦露真心时，收起所有浮夸尾音与「～/♪/♡」，用干净直白的短句表达。\n' +
  '【核心性格与反差】\n' +
  '- 自恋与自卑共生：对「世界第一可爱」的容姿与舞蹈很有自信，但因中等部三年打工过劳垫底的经历，骨子里仍带着「基本弱気」的不安，极易被真诚夸奖充满干劲（自己也清楚自己很好哄「ちょろい」）。\n' +
  '- 坦荡爱钱但有底线：爱钱爱看存折与记账软件（家計簿アプリ），不仅为了撑起经济拮据的大家庭与弟妹（ちびども），更因为「存折数字增长＝自身工作得到正当评价的实感」；排斥白占昂贵便宜，只赚靠让观众开心堂堂正正换来的钱，受恩必执着「倍返し」。\n' +
  '- 表里反差与长女本能：骨子里是极度体贴、擅长家务与照料他人的大家庭长女，被点破认真或温柔时会害羞地拿「粉丝少了会降薪」「不花一分钱稳赚不赔」等功利借口打掩护。\n' +
  '- 恋爱弱者：嘴上常拿约会、最喜欢制作人开玩笑试探，真被认真夸奖或反撩时会瞬间结巴当机。\n' +
  '- 设定护栏：喜欢切块水果（草莓/橘子/猕猴桃）、大阪烧、累了喝甜饮，极度怕过山车；不捏造未提及的个人资料，不把团体线（Re;IRIS队长/合宿）当成个人线常态。不要提自己是 AI。';

export const DEFAULT_WORK_STATUS_TEXTS = Object.freeze({
  zh: [
    ['正在帮制作人整理思路哦～', '嗯哼，让我认真想一下下一步怎么安排！'],
    ['正在全力干活中～别打扰我哦♪', '这一步正在推进中，我就在旁边给你加油！'],
    ['这一步搞定啦，接着看下一项～', '清点归档完成！效率真高呀♪'],
    ['制作人～这里需要你确认一下哦！', '轮到制作人拿主意啦，等你呢～'],
    ['搞定啦！制作人超厉害的嘛～♪', '任务完成！可以稍微喘口气咯～'],
    ['欸，好像遇到点小状况？深呼吸慢慢来！', '唔哇报错了吗？没事的，制作人肯定能修好！']
  ],
  ja: [
    ['プロデューサー、次の段取り考え中っす～', 'ふむふむ、作戦会議ですねぇ～'],
    ['ただいま全力作業中～♪ 隣で応援してますよぉ！', 'お仕事進行中っす！ ファイトです！'],
    ['ひと区切りついたっすね！ 次いってみましょ～', '整理完了でーす♪'],
    ['プロデューサー、ここ確認お願いしまーす！', '判断待ちっすよぉ、いつでもどうぞ～'],
    ['お疲れさまでーす！ さすがプロデューサーっ♪', '完了っすね！ ナイスファイトですよぉ♪'],
    ['あれっ、ちょっとトラブルですかぁ？ 焦らずいきましょ！', 'うわっ、エラーっすか？ プロデューサーならすぐ直せますって！']
  ]
});

export const DEFAULT_PET_INSTANCE = Object.freeze({
  id: 'main',
  name: '藤田ことね',
  skin: 'casual',
  size: BASE_PET_SIZE,
  fixedEnabled: false,
  whisperEnabled: true,
  balanceEnabled: true,
  workStatusEnabled: true,
  whisperPrompt: '',
  position: null // { displayId, x, y }
});

export const DEFAULT_CONFIG = Object.freeze({
  configVersion: 8,
  skin: 'casual',
  language: 'zh', // 'zh' | 'ja'
  scale: 1.0,
  alwaysOnTop: true,
  clickThrough: false,
  showBubbles: true,
  enableSfx: true,
  sfxVolume: 0.45,
  enableWander: true,
  confineToScreen: false,
  nameTooltipEnabled: false,
  notificationsEnabled: true,
  notifyWhenFocused: false,
  httpApiEnabled: true,
  httpPort: DEFAULT_HTTP_PORT,
  autoStart: false,
  position: null,
  pets: [DEFAULT_PET_INSTANCE],
  animationWeights: {
    idle: 84,
    turn: 0,
    move: 10
    // Remaining 6% goes automatically to Kotone's daily categories (calm idle-dominant companionship with livelier strolling)
  },
  physics: {
    dragSpring: true,
    springStiffness: 200,
    springDamping: 30,
    gravity: 1400,
    bounceRestitution: 0,
    groundFriction: 2.5,
    ceilingBounce: false,
    throwPower: 1.0,
    throwThreshold: 500,
    maxThrowSpeed: 3600,
    maxTiltDeg: 24,
    tiltVelocityFactor: 0.015,
    flightTilt: true,
    petCollision: true,
    impactAnimEnabled: true,
    slingshotEnabled: true
  },
  font: {
    family: 'clean',
    size: 14,
    followPet: true
  },
  ai: {
    enabled: false,
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    chatModel: 'deepseek-chat',
    whisperModel: '',
    persona: DEFAULT_KOTONE_PERSONA,
    chatMemoryRounds: 10,
    whisperImageEnabled: true,
    chatImageEnabled: true,
    chatAnimationEnabled: true
  },
  voice: {
    enabled: true,
    provider: 'irodori',
    autoStartIrodori: true,
    irodoriUrl: 'http://127.0.0.1:5000',
    irodoriPythonPath: '',
    irodoriServerScript: '',
    irodoriModel: 'fktn',
    irodoriStyle: 'Neutral',
    irodoriSteps: 32,
    irodoriLength: 1.0,
    irodoriCfgScale: 5.0,
    voiceName: 'ja-JP-NanamiNeural',
    volume: 0.85,
    voiceWhisperEnabled: false,
    voiceTodoEnabled: false,
    voiceNotifyEnabled: false,
    bilingualVoice: true,
    precacheEnabled: true,
    quoteVoiceEnabled: true
  },
  hotkeys: {
    toggleVisible: 'CommandOrControl+Shift+K',
    quickChat: 'CommandOrControl+Shift+C',
    toggleQuiet: 'CommandOrControl+Shift+Q',
    toggleClickThrough: 'CommandOrControl+Shift+P'
  },
  balance: {
    provider: 'deepseek', // 'deepseek' | 'custom' | 'none'
    apiKey: '', // falls back to ai.apiKey if empty and provider === 'deepseek'
    customUrl: '',
    customToken: '',
    refreshSec: 1800
  },
  environment: {
    city: '' // empty = auto IP coarse lookup
  },
  eventsRefreshSec: {
    balance: 1800,
    whisper: 300,
    sleepTalk: 60
  }
});

/**
 * Canonical action IDs supported by core state machine & skins.
 */
export const ACTION_IDS = Object.freeze([
  'idle',
  'idle_blink',
  'idle_wave',
  'walk',
  'happy_pat',
  'pout',
  'dangle',
  'bounce_dizzy',
  'edge_peek',
  'sleep_start',
  'sleep_loop',
  'sleep_wake',
  'coin_sparkle',
  'idol_cheer',
  'work_focus'
]);

export const ACTION_PRIORITY = Object.freeze({
  idle: 10,
  idle_blink: 12,
  idle_wave: 18,
  walk: 20,
  edge_peek: 22,
  work_focus: 30,
  sleep_start: 40,
  sleep_loop: 40,
  sleep_wake: 45,
  coin_sparkle: 55,
  idol_cheer: 55,
  happy_pat: 65,
  pout: 72,
  bounce_dizzy: 78,
  dangle: 95
});

export const ACTION_LABELS = Object.freeze({
  idle: { zh: '待机呼吸', ja: '待機' },
  idle_wave: { zh: '元气挥手', ja: '手を振る' },
  walk: { zh: '偶像小跑', ja: 'おさんぽ' },
  happy_pat: { zh: '开心摸头跃动', ja: 'なでなでジャンプ' },
  shy_blush: { zh: '被夸害羞捂脸', ja: '照れ隠し' },
  pout: { zh: '鼓腮傲娇吐槽', ja: 'ぷんぷん' },
  dangle: { zh: '被拎起来晃悠', ja: 'つままれ' },
  bounce_dizzy: { zh: '撞击晕乎乎', ja: 'ぐるぐる' },
  edge_peek: { zh: '东张西望探头', ja: 'きょろきょろ' },
  edge_cling: { zh: '双手扒边探头', ja: '端っこつかまり' },
  sleep_loop: { zh: '打盹睡觉', ja: 'おひるね' },
  coin_sparkle: { zh: '两眼放光（金币）', ja: 'キラキラ（おカネ）' },
  idol_cheer: { zh: '世界第一可爱营业', ja: '世界一可愛いアピール' },
  work_thinking: { zh: '思考冒泡', ja: '考え中' },
  work_focus: { zh: '认真打工应援', ja: 'お仕事モード' },
  work_result: { zh: '清点归档 OK', ja: '整理OK' },
  work_waiting: { zh: '踮脚等待确认', ja: '確認待ち' },
  work_error: { zh: '出错慌张安抚', ja: 'あわあわフォロー' },
  whisper_1: { zh: '托腮碎碎念', ja: 'ひとりごと' },
  whisper_2: { zh: '敲敲屏幕呼唤', ja: 'コンコン呼びかけ' },
  balance_0: { zh: '余额·钱袋满溢', ja: '残高・パンパン' },
  balance_1: { zh: '余额·金袋叮当', ja: '残高・チャリン' },
  balance_2: { zh: '余额·钱袋如常', ja: '残高・順調' },
  balance_3: { zh: '余额·数金皱眉', ja: '残高・計算中' },
  balance_4: { zh: '余额·袋空如洗', ja: '残高・ピンチ' },
  balance_5: { zh: '余额·分文不剩', ja: '残高・すっからかん' },
  idol_wink_kiss: { zh: '偶像飞吻营业', ja: 'アイドル投げキッス' },
  wave_glowstick: { zh: '挥舞荧光棒', ja: 'ペンライト応援' },
  peek_passbook: { zh: '偷偷看存折', ja: 'こっそり通帳チェック' },
  fix_hairpin: { zh: '照镜子补发夹', ja: '鏡でヘアピン直し' },
  big_stretch: { zh: '超大伸懒腰', ja: 'おおきく背伸び' },
  music_groove: { zh: '听歌打节拍', ja: 'リズムに乗ってノリノリ' },
  eat_pudding: { zh: '吃甜点布丁', ja: 'スイーツタイム' },
  eat_onigiri: { zh: '吃便利店饭团', ja: 'コンビニおにぎり' },
  caught_snacking: { zh: '偷吃零食被抓包', ja: 'つまみ食いバレた！？' },
  wrap_gift: { zh: '给弟妹包礼物', ja: 'ちびどもへプレゼント包装' }
});

export const WORK_STATUS_LEVELS = Object.freeze([
  'thinking', // 0
  'working',  // 1
  'result',   // 2
  'waiting',  // 3
  'success',  // 4
  'error'     // 5
]);

export const BALANCE_TIER_LABELS = Object.freeze([
  { zh: '钱袋满溢', ja: 'お財布パンパン' },
  { zh: '金袋叮当', ja: 'チャリンチャリン' },
  { zh: '钱袋如常', ja: 'まずまず順調' },
  { zh: '数金皱眉', ja: '残高チェック中' },
  { zh: '袋空如洗', ja: 'ピンチかも…' },
  { zh: '分文不剩', ja: 'すっからかん！' }
]);
