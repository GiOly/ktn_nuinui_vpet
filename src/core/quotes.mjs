/**
 * Canonical Fujita Kotone (藤田ことね) bilingual quote pools with paired zh/ja lines
 * and dedicated Irodori-TTS v5 emotional styles.
 *
 * Aligned with D:\Data\Source\gakumas\idol-chat\data\persona\fktn.json and kotone.md:
 *   - First-person: あたし / 我
 *   - Addresses user: プロデューサー / 制作人
 *   - Tone: playful elongated half-keigo (～ですよぉ～, ～まーす♪, ～っす),
 *     snapping into blunt tsukkomi (おい, ったく, ～じゃん) when poked repeatedly.
 */

export const KOTONE_QUOTE_PAIRS = Object.freeze({
  welcome: Object.freeze([
    Object.freeze({
      zh: '啊，制作人！欸欸，今天也要好好看着世界第一可爱的我哦～♪',
      ja: 'あ、プロデューサー！ ねえねえ、今日も世界一可愛いあたし、ちゃーんと見ててくださいよぉ～♪',
      style: 'Excited'
    }),
    Object.freeze({
      zh: '辛苦啦～制作人！今天的工作从哪件开始呀？能发挥琴音可爱之处的话就更好啦～',
      ja: 'お疲れさまでーす、プロデューサー！ 今日のお仕事、何からです？',
      style: 'Happy'
    }),
    Object.freeze({
      zh: '好～的！藤田琴音，随时待命中っす♪',
      ja: 'はぁ～い！ 藤田ことね、いつでも準備オッケーっす♪',
      style: 'Happy'
    })
  ]),
  pat: Object.freeze([
    Object.freeze({
      zh: '欸嘿嘿～再多夸夸我也可以哦？……不对，你这么认真看着我摸头，我也会害羞的啦。',
      ja: 'へへー、もっと褒めてもいいんですよぉ？ ……って、そんな真顔で撫でられると、あたしも照れるんですけど。',
      style: 'Shy'
    }),
    Object.freeze({
      zh: '哇～制作人也太喜欢我了吧～？好啦好啦，看在你的份上就让你多摸一会儿♪',
      ja: 'もぉ……ほーんとプロデューサーは、あたしのコト好きですよね～？',
      style: 'Playful'
    }),
    Object.freeze({
      zh: '嗯哼哼～♪ 摸头虽然不能当饭吃……不过干劲确实涨上来啦！',
      ja: 'むふふ～♪ 撫でられてもギャラは出ないけどぉ……モチベは上がるかもですっ！',
      style: 'Happy'
    }),
    Object.freeze({
      zh: '呀，发型要弄乱啦……不过是制作人的话，算了，原谅你咯～',
      ja: 'ちょ、編み込み崩れちゃいますってばぁ……まぁ、プロデューサーならいっか♪',
      style: 'Shy'
    })
  ]),
  pout: Object.freeze([
    Object.freeze({
      zh: '喂！别一直戳我啦！就算是我也是会生气的哦——！',
      ja: 'おいっ！ つつきすぎじゃん！ さすがのあたしでも怒りますよぉー！？',
      style: 'Angry'
    }),
    Object.freeze({
      zh: '真是的，制作人你很闲吗！？要戳的话先付出场费啊喂！',
      ja: 'ったく、プロデューサー暇なんですかぁ？ 触るならちゃんとギャラ発生しますからねっ！',
      style: 'Angry'
    }),
    Object.freeze({
      zh: '唔咕……再戳下去我真不理你了啦，搞什么嘛！',
      ja: 'むぅ……もう知らないっすからね！ ったく、しょうがねーなぁ……',
      style: 'Angry'
    })
  ]),
  dangle: Object.freeze([
    Object.freeze({
      zh: '哇哇哇！？制作人、抓太高了啦！快把我放下来嘛——！',
      ja: 'うわわっ！？ プロデューサー、急に持ち上げないでくださいよぉー！',
      style: 'Surprised'
    }),
    Object.freeze({
      zh: '欸！？突然拎起来干嘛呀！我的防风外套都要滑下来啦！',
      ja: 'ちょっ、アウターずれちゃいますってばぁ！ 降ろしてくださーい！',
      style: 'Troubled'
    }),
    Object.freeze({
      zh: '呜哇～悬空好晃啊……制作人你别乱甩哦！？',
      ja: 'ひゃっ！？ ぶらぶら揺らすの禁止っすからね！？',
      style: 'Surprised'
    })
  ]),
  dizzy: Object.freeze([
    Object.freeze({
      zh: '转、转晕了啦……星星都在绕着我的存折转圈圈……',
      ja: 'うぅ～目が回るぅ……お星さまが通帳の周りを回ってるぅ……',
      style: 'Troubled'
    }),
    Object.freeze({
      zh: '呜呜～制作人扔太用力了啦！这得算工伤补贴哦……',
      ja: 'ちょ、投げすぎですよぉプロデューサー！ これ労災っすからね……',
      style: 'Troubled'
    })
  ]),
  coin: Object.freeze([
    Object.freeze({
      zh: '哇！？闪闪发光的金币！？我超喜欢钱的啦～♡ 别跑呀！',
      ja: 'わっ！？ キラキラしてるっ！ おカネだいしゅきぃ～♡ 待ってくださーい！',
      style: 'Excited'
    }),
    Object.freeze({
      zh: '等等、那是给我的零花钱吗！？恭敬不如从命啦～♪',
      ja: 'えっ、それあたしの臨時ボーナスです！？ ありがたくいただきまーす♪',
      style: 'Excited'
    }),
    Object.freeze({
      zh: '呼呼呼……要是攒够了就能给家里的那群小不点买好多好吃的啦♪',
      ja: 'むふふふ……これがあればちびどもにも美味しいもの買ってあげられるかもぉ～♪',
      style: 'Happy'
    }),
    Object.freeze({
      zh: 'おカネ（钱钱）就在眼前！琴音全力冲刺～！！',
      ja: '目の前におカネがっ！ ことね、全力ダッシュでーす♪',
      style: 'Excited'
    })
  ]),
  glowstick: Object.freeze([
    Object.freeze({
      zh: '黄色荧光棒！！看到啦制作人！世界第一可爱的琴音来给你比心咯～♪',
      ja: '黄色のペンライトっ！ 見えてますよぉプロデューサー！ 世界一可愛いことねだよっ♪',
      style: 'Excited'
    }),
    Object.freeze({
      zh: '呼呼～♪ 挥得这么卖力，是不是完全迷上我啦？再来一波安可吧！',
      ja: 'へへっ♪ そんなに振ってくれて、もうあたしにメロメロですね～？',
      style: 'Playful'
    }),
    Object.freeze({
      zh: '偶像藤田琴音，营业全开っす！制作人的应援我全部收到啦♡',
      ja: 'アイドル藤田ことね、全力アピールっす！ 応援ありがとーございますっ♡',
      style: 'Excited'
    })
  ]),
  sleep: Object.freeze([
    Object.freeze({
      zh: '好～的，那我就乖乖休息一会儿咯……晚安，制作人。',
      ja: 'はぁ～い。ちょっとだけお休みしますねぇ……おやすみなさい、プロデューサー。',
      style: 'Whisper'
    }),
    Object.freeze({
      zh: '呼啊……稍微眯一下下，醒来再继续努力赚钱……zzz',
      ja: 'ふぁぁ……少しだけ寝ますね……起きたらまた頑張るっす……zzz',
      style: 'Whisper'
    })
  ]),
  sleep_mumble: Object.freeze([
    Object.freeze({
      zh: '唔嗯……存折的数字……又多了一个零……呼呼……',
      ja: 'むにゃ……預金通帳のケタが……ふふふ……',
      style: 'Whisper'
    }),
    Object.freeze({
      zh: '小不点们……别抢布丁啦……zzz',
      ja: 'ちびどもぉ……プリン取り合いしちゃダメだよぉ……zzz',
      style: 'Whisper'
    })
  ]),
  wake: Object.freeze([
    Object.freeze({
      zh: '呼啊～睡得好香！制作人，我满血复活回来啦♪',
      ja: 'ふぁ～よく寝たぁ！ プロデューサー、ことね復活でーす♪',
      style: 'Warm'
    }),
    Object.freeze({
      zh: '嗯嗯！休息完毕！接下来有什么好活儿尽管交给我吧～',
      ja: 'おっけ～！ 充電完了っす！ 次のお仕事、なんでも来いですよぉ～',
      style: 'Warm'
    })
  ]),
  edge_peek: Object.freeze([
    Object.freeze({
      zh: '盯——制作人你在偷偷摸鱼还是在认真干活呀？',
      ja: 'じーっ……プロデューサー、ちゃんと仕事してますぅ？',
      style: 'Playful'
    }),
    Object.freeze({
      zh: '探头♪ 别忘了屏幕边边还有一只世界第一可爱的我哦～',
      ja: 'ひょっこり♪ 画面の端っこにも世界一可愛いあたしがいますからね～',
      style: 'Happy'
    })
  ]),
  work_focus: Object.freeze([
    Object.freeze({
      zh: '制作人正在认真忙着呢……好！我也在旁边乖乖应援加油っす！',
      ja: 'プロデューサーお仕事中っすね……よし、あたしも隣で応援モードでーす！',
      style: 'Warm'
    }),
    Object.freeze({
      zh: 'OK～不打扰你，我就在这里默默算下个月的演出预算～',
      ja: 'おっけ～、邪魔しないように静かに見守ってますねぇ♪',
      style: 'Inner'
    })
  ]),
  hook_done: Object.freeze([
    Object.freeze({
      zh: '搞定啦！制作人超厉害的嘛～♪ 要不要稍微歇口气呀？',
      ja: 'お疲れさまでーす！ さすがプロデューサーっ♪ ちょっと休憩します？',
      style: 'Excited'
    }),
    Object.freeze({
      zh: '辛苦啦制作人！干得漂亮っす♪',
      ja: '完了っすね！ ナイスファイトですよぉ、プロデューサー♪',
      style: 'Happy'
    })
  ]),
  hook_error: Object.freeze([
    Object.freeze({
      zh: '欸、好像出小状况了？别急别急，深呼吸一下再看呗！',
      ja: 'あれっ、なんかトラブルですかぁ？ 焦らず深呼吸していきましょ！',
      style: 'Troubled'
    }),
    Object.freeze({
      zh: '唔哇，报错了吗？没事的制作人，慢慢排查肯定能搞定啦！',
      ja: 'うわっ、エラーっすか？ 大丈夫、プロデューサーならすぐ直せますって！',
      style: 'Troubled'
    })
  ])
});

/**
 * Backward-compatible `{ [category]: { zh: string[], ja: string[] } }` view derived from `KOTONE_QUOTE_PAIRS`.
 */
export const KOTONE_QUOTES = Object.freeze(
  Object.fromEntries(
    Object.entries(KOTONE_QUOTE_PAIRS).map(([category, entries]) => [
      category,
      Object.freeze({
        zh: Object.freeze(entries.map((e) => e.zh)),
        ja: Object.freeze(entries.map((e) => e.ja))
      })
    ])
  )
);

/**
 * 6-tier Japanese voice lines aligned with `DEFAULT_WORK_STATUS_TEXTS` indices 0..5
 * (thinking, working, result, waiting, success, error).
 */
export const DEFAULT_WORK_STATUS_JA = Object.freeze([
  Object.freeze({ ja: 'プロデューサー、次の段取り考え中っす～', style: 'Inner' }),
  Object.freeze({ ja: 'ただいま全力作業中っす！ 隣で応援してますよぉ♪', style: 'Warm' }),
  Object.freeze({ ja: 'ひと区切りついたっすね！ 整理完了でーす♪', style: 'Warm' }),
  Object.freeze({ ja: 'プロデューサー、ここ確認お願いしまーす！', style: 'Troubled' }),
  Object.freeze({ ja: 'お疲れさまでーす！ さすがプロデューサーっ♪', style: 'Excited' }),
  Object.freeze({ ja: 'うわっ、エラーっすか？ 焦らずいきましょ！', style: 'Troubled' })
]);

/**
 * 6-tier Japanese voice lines aligned with `BALANCE_TIER_LABELS` indices 0..5.
 */
export const BALANCE_TIER_QUOTES_JA = Object.freeze([
  Object.freeze({ ja: 'わっ、お財布パンパンっす！ 今日はご褒美にプリン食べちゃいましょ♪', style: 'Excited' }),
  Object.freeze({ ja: 'チャリンチャリン♪ 残高ばっちり余裕ありっすよぉ！', style: 'Happy' }),
  Object.freeze({ ja: '残高はまずまず順調っすね～、この調子でいきましょ♪', style: 'Warm' }),
  Object.freeze({ ja: 'んー、そろそろ残高気にしたほうがいいかもっす……', style: 'Troubled' }),
  Object.freeze({ ja: 'うわっ、残高ピンチっすよプロデューサー！ 節約モード突入っす！', style: 'Troubled' }),
  Object.freeze({ ja: 'すっからかんじゃないですかぁ……プロデューサー、おカネないっすぅ……', style: 'Sad' })
]);

function createShuffledBagPicker(random = Math.random) {
  const bags = new Map();
  const lastIdx = new Map();

  return function nextIndex(key, length) {
    if (length <= 0) return -1;
    if (length === 1) return 0;

    let bag = bags.get(key);
    if (!bag || bag.length === 0) {
      bag = Array.from({ length }, (_, i) => i);
      for (let i = bag.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        const tmp = bag[i];
        bag[i] = bag[j];
        bag[j] = tmp;
      }
      const prev = lastIdx.get(key);
      if (prev !== undefined && bag[0] === prev && bag.length > 1) {
        const swapPos = 1 + Math.floor(random() * (bag.length - 1));
        const tmp = bag[0];
        bag[0] = bag[swapPos];
        bag[swapPos] = tmp;
      }
      bags.set(key, bag);
    }

    const idx = bag.shift();
    lastIdx.set(key, idx);
    return idx;
  };
}

const defaultBagPicker = createShuffledBagPicker(Math.random);

/**
 * Picks a paired bilingual quote `{ text, voiceText, style, idx }` without A-B-A-B repetition.
 * `text` follows `language` (`'zh'` or `'ja'`), while `voiceText` is always the authentic Japanese line.
 */
export function pickQuotePair(category, language = 'zh') {
  const entries = KOTONE_QUOTE_PAIRS[category];
  if (!Array.isArray(entries) || entries.length === 0) return null;

  const idx = defaultBagPicker(category, entries.length);
  const entry = entries[idx];
  const lang = language === 'ja' ? 'ja' : 'zh';
  return {
    text: entry[lang],
    voiceText: entry.ja,
    style: entry.style,
    idx
  };
}

/**
 * Backward-compatible helper returning only the localized quote string.
 */
export function pickQuote(category, language = 'zh') {
  return pickQuotePair(category, language)?.text ?? null;
}

/**
 * Returns deduplicated `{ text: ja, style, tag }` entries ordered by interaction frequency
 * for background Irodori-TTS precaching upon server startup.
 */
export function getPrecacheQuoteEntries() {
  const orderedCategories = [
    'welcome',
    'pat',
    'pout',
    'coin',
    'glowstick',
    'wake',
    'sleep',
    'dangle',
    'dizzy',
    'edge_peek',
    'hook_done',
    'hook_error',
    'work_focus',
    'sleep_mumble'
  ];

  const seen = new Set();
  const out = [];

  function pushUnique(ja, style, tag) {
    const text = String(ja || '').trim();
    const safeStyle = String(style || 'Neutral').trim() || 'Neutral';
    if (!text) return;
    const key = `${safeStyle}|${text}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ text, style: safeStyle, tag });
  }

  for (const cat of orderedCategories) {
    const entries = KOTONE_QUOTE_PAIRS[cat];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      pushUnique(entry.ja, entry.style, cat);
    }
  }

  for (let i = 0; i < DEFAULT_WORK_STATUS_JA.length; i++) {
    const entry = DEFAULT_WORK_STATUS_JA[i];
    pushUnique(entry.ja, entry.style, `work_status_${i}`);
  }

  for (let i = 0; i < BALANCE_TIER_QUOTES_JA.length; i++) {
    const entry = BALANCE_TIER_QUOTES_JA[i];
    pushUnique(entry.ja, entry.style, `balance_${i}`);
  }

  return out;
}

export function createQuotePicker({ clock = Date.now, random = Math.random, minIntervalMs = 20000 } = {}) {
  let lastShownAt = -Infinity;
  const pickNextIndex = createShuffledBagPicker(random);

  function pickPair(kind, language = 'zh', { force = false, customPool = null } = {}) {
    const now = clock();
    if (!force && now - lastShownAt < minIntervalMs) return null;

    const lang = language === 'ja' ? 'ja' : 'zh';
    const customLangPool = customPool?.[kind]?.[lang];
    if (Array.isArray(customLangPool) && customLangPool.length > 0) {
      const idx = pickNextIndex(`custom:${kind}:${lang}`, customLangPool.length);
      const customJaPool = customPool?.[kind]?.ja;
      const defaultPair = KOTONE_QUOTE_PAIRS[kind]?.[idx];
      lastShownAt = now;
      return {
        text: customLangPool[idx],
        voiceText: (Array.isArray(customJaPool) && customJaPool[idx]) || defaultPair?.ja || customLangPool[idx],
        style: defaultPair?.style || 'Neutral',
        idx
      };
    }

    const pairs = KOTONE_QUOTE_PAIRS[kind];
    if (!Array.isArray(pairs) || pairs.length === 0) return null;

    const idx = pickNextIndex(kind, pairs.length);
    const entry = pairs[idx];
    lastShownAt = now;
    return {
      text: entry[lang],
      voiceText: entry.ja,
      style: entry.style,
      idx
    };
  }

  function pick(kind, language = 'zh', opts = {}) {
    return pickPair(kind, language, opts)?.text ?? null;
  }

  return { pick, pickPair };
}
