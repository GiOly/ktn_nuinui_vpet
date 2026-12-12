/**
 * Canonical Fujita Kotone (藤田ことね) bilingual quote pools with paired zh/ja lines
 * and dedicated Irodori-TTS v5 emotional styles.
 *
 * Grounded in D:\Data\Source\Gakumas:
 *   - docs/character_codex/03_fktn_藤田ことね.md (6,652 ADV lines, 449 stories)
 *   - data/website_mirror/.../idol/kotone/index.html (official profile: 04-29, 15yo, O-type, 156cm, Saitama)
 *   - Real Kotone Japanese fingerprint: stretched half-keigo (～ですよぉ, ～ますぅ, ～でーす♪, ～んですケド, ～じゃん),
 *     keeping ～っす rare (<= 8%, matching canon 1.37% family frequency — never 体育会系 spam).
 *   - Global zh naming unified to 「ことね」 (formal idol self-intro uses 「藤田ことね」).
 */

export const KOTONE_QUOTE_PAIRS = Object.freeze({
  welcome: Object.freeze([
    Object.freeze({
      zh: '啊，制作人！欸欸，今天也要好好看着世界第一可爱的ことね哦～♪',
      ja: 'あ、プロデューサー！ ねえねえ、今日も世界一可愛いあたし、ちゃーんと見ててくださいよぉ～♪',
      style: 'Excited'
    }),
    Object.freeze({
      zh: '辛苦啦～制作人！今天的工作从哪件开始呀？能赚大钱的话我干劲直接 MAX 哦～♪',
      ja: 'お疲れ様でーす、プロデューサー！ 今日のお仕事、何からですぅ？ 稼げるヤツならやる気マックスですよぉ♪',
      style: 'Happy'
    }),
    Object.freeze({
      zh: '好～的！藤田ことね，随时准备就绪咯♪',
      ja: 'はぁ～い！ 藤田ことね、いつでも準備オッケーでーす♪',
      style: 'Happy'
    })
  ]),
  pat: Object.freeze([
    Object.freeze({
      zh: '真是的……制作人果然超喜欢我的吧～？欸嘿嘿，我很好哄的，你这么夸我会直接开心起来的哦♡',
      ja: 'もぉ……ほーんとプロデューサーは、あたしのコト好きですよね～？ えへへ、あたしチョロいんで嬉しくなっちゃいますよぉ♡',
      style: 'Playful'
    }),
    Object.freeze({
      zh: '嘿嘿～♪ 虽然摸头也不会发演出费啦……不过自我肯定感确实充上电了哦！',
      ja: 'にひー♪ 撫でられてもギャラは出ないケドぉ……自己肯定感、チャージされちゃいますっ！',
      style: 'Happy'
    }),
    Object.freeze({
      zh: '欸嘿嘿～制作人摸头的手暖乎乎的，感觉现在能一口气跳完三首歌呢♪',
      ja: 'えへへ～、プロデューサーの手あったかぁい♪ これならレッスン三本連続でもいけちゃいますよぉ！',
      style: 'Happy'
    })
  ]),
  shy_blush: Object.freeze([
    Object.freeze({
      zh: '等、等一下！这么直球夸我会让我真的信以为真的啦……制作人犯规！',
      ja: 'ちょ、ちょっとぉ！ そんな真っ直ぐ褒められたらホントに信じちゃうじゃないですかぁ……プロデューサーのバカっ♡',
      style: 'Shy'
    }),
    Object.freeze({
      zh: '呀～好开心……不行不行，太好哄会被看扁的！……再夸一句就好啦（偷瞄）',
      ja: 'や～嬉しぃ……って、カンタンに喜ぶとチョロいってバレちゃう！ ……あと一回だけ、いいですよぉ？',
      style: 'Shy'
    }),
    Object.freeze({
      zh: '唔……被制作人这么宠着，总觉得像做梦一样呢。谢谢你一直看着ことね♡',
      ja: 'うぅ……こんなに甘やかされると夢みたいなんですケド。……いつも見ててくれて、ありがとうございますっ♡',
      style: 'Shy'
    }),
    Object.freeze({
      zh: '欸嘿嘿～再多夸夸我也可以哦？……不对，制作人这么一本正经地摸我头，我也是会害羞的啦。',
      ja: 'えへへ～、もっと褒めてもいーですよぉ？ ……って、そんな真顔で撫でられると、あたしも照れるんですけどぉ……',
      style: 'Shy'
    }),
    Object.freeze({
      zh: '呀，编发都要弄乱啦……不过是制作人的话，好吧，就原谅你咯♪',
      ja: 'ちょ、編み込み崩れちゃいますってばぁ……まぁ、プロデューサーならいっか♪',
      style: 'Shy'
    })
  ]),
  idle_wave: Object.freeze([
    Object.freeze({
      zh: '呀吼～制作人！只要叫我一声，世界第一可爱的ことね随时在哦♪',
      ja: 'やっほー、プロデューサー！ 呼んでくれたら世界一可愛いあたし、いつでも駆けつけますよぉ♪',
      style: 'Happy'
    }),
    Object.freeze({
      zh: '最喜欢被夸奖、最喜欢夸奖我的人啦～制作人现在有空理理ことね吗♪',
      ja: '褒められるのが好き！ 褒めてくれる人が好きっ！ ……ってワケで、ちょっと構ってくれません？♪',
      style: 'Playful'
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
      zh: '唔唔……再戳下去我真不理你了哦！真是的，真拿你没办法啦……',
      ja: 'むぅ……もう知らないですからね！ ったく、しょうがねーなぁ……',
      style: 'Angry'
    })
  ]),
  dangle: Object.freeze([
    Object.freeze({
      zh: '哇哇哇！？制作人，别突然把我拎起来嘛——！',
      ja: 'うわわっ！？ プロデューサー、急に持ち上げないでくださいよぉー！',
      style: 'Surprised'
    }),
    Object.freeze({
      zh: '等一下，外套都要滑下来啦！快把我放下来——！',
      ja: 'ちょっ、アウターずれちゃいますってばぁ！ 降ろしてくださーい！',
      style: 'Troubled'
    }),
    Object.freeze({
      zh: '呀！？禁止这样晃来晃去啦！比过山车还吓人，我真受不了啊喂！？',
      ja: 'はぇぇッ！？ ぶらぶら揺らすの禁止ですからね！？ ジェットコースター並みにムリなんでっ！',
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
      zh: '呜呜～制作人扔太用力了啦！这得算特技演出费加钱哦……',
      ja: 'ちょ、投げすぎですよぉプロデューサー！ これ、ちゃんと追加ギャラ請求しますからね……',
      style: 'Troubled'
    })
  ]),
  sleep: Object.freeze([
    Object.freeze({
      zh: '好～的，那我就乖乖休息一会儿咯……晚安，制作人。',
      ja: 'はぁ～い。ちょっとだけお休みしますねぇ……おやすみなさい、プロデューサー。',
      style: 'Whisper'
    }),
    Object.freeze({
      zh: '呼啊……稍微眯一下下……醒来再继续好好努力哦……',
      ja: 'ふぁぁ……少しだけ寝ますねぇ……起きたらまたガンバりますから……',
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
      zh: '唔嗯……姐姐会努力的啦……小不点们要乖乖的哦……',
      ja: 'むにゃ……お姉ちゃんガンバるからなぁ……ちびども、いい子にしてろよ～……',
      style: 'Whisper'
    })
  ]),
  sleep_refuse: Object.freeze([
    Object.freeze({
      zh: '唔……让我再睡五分钟嘛制作人……',
      ja: 'むにゃ……あと5分だけ寝かせてくださいよぉ……',
      style: 'Whisper'
    }),
    Object.freeze({
      zh: '呼啊……现在是偶像充电时间，别吵我啦……',
      ja: 'すやぁ……今はアイドル充電タイムなんですよぉ……',
      style: 'Whisper'
    })
  ]),
  coin: Object.freeze([
    Object.freeze({
      zh: '哇！？亮闪闪的！最喜欢钱钱啦～等等我呀！',
      ja: 'わっ！？ キラキラしてるっ！ おカネだいしゅきぃ～ 待ってくださーい！',
      style: 'Excited'
    }),
    Object.freeze({
      zh: '欸，那是给ことね的临时奖金吗！？那我就不客气收下啦，工作上一定加倍奉还哦♪',
      ja: 'えっ、それあたしの臨時ボーナスです！？ ありがたくいただいて、お仕事で倍返ししますからねっ',
      style: 'Excited'
    }),
    Object.freeze({
      zh: '嘿嘿嘿……有了这个，说不定还能给家里的小不点们买好吃的呢～♪',
      ja: 'くふふふ……これがあれば、ちびどもにも美味しいもの買ってあげられるかもぉ～',
      style: 'Happy'
    }),
    Object.freeze({
      zh: '钱钱能量，充能完毕♪ ことね全力冲刺出发啦！',
      ja: 'おカネぱわー、チャーーーージッ ことねちゃん、全力ダッシュでーす！',
      style: 'Excited'
    })
  ]),
  wake: Object.freeze([
    Object.freeze({
      zh: '呼啊～睡得好香！制作人，ことね满血复活回来啦♪',
      ja: 'ふぁ～よく寝たぁ！ プロデューサー、ことねちゃん復活でーす♪',
      style: 'Warm'
    }),
    Object.freeze({
      zh: '嗯嗯！充电完毕！接下来有什么好活儿尽管交给我吧～',
      ja: 'おっけ～！ 充電完了ですよぉ！ 次のお仕事、なんでも来いでーす♪',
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
      zh: '探头♪ 别忘了屏幕边边还有一只世界第一可爱的ことね哦～',
      ja: 'ひょっこり♪ 画面の端っこにも世界一可愛いあたしがいますからね～',
      style: 'Happy'
    })
  ]),
  local_whisper: Object.freeze([
    Object.freeze({
      zh: '制作人忙完这阵记得喝口水哦——才不是担心你，你累倒了谁带我赚大钱呀！',
      ja: 'プロデューサー、ひと段落したらちゃんと水分取ってくださいね？ 倒れられたら困りますから！',
      style: 'Warm'
    }),
    Object.freeze({
      zh: '呼……虽然平时总嘴硬，但只要被制作人夸一句，我真的马上就能支棱起来呢。',
      ja: 'ふぅ……あたし基本弱気なんですケド、プロデューサーに褒められると一瞬で元気出ちゃうんですよねぇ。',
      style: 'Inner'
    }),
    Object.freeze({
      zh: '唔，今天要不要给家里的那群小不点打个电话呢～顺便炫耀一下最近很努力！',
      ja: 'んー、今日ちびどもに電話しよっかなぁ～♪ ちゃんと頑張ってるぞーって報告しなくちゃ！',
      style: 'Warm'
    }),
    Object.freeze({
      zh: '对了制作人，之前咲季又拉着我比体力，差点没把我累趴下……下次你可得帮我挡一挡呀！',
      ja: 'そういえばプロデューサー、咲季にまた体力勝負挑まれてヘトヘトなんですケドぉ……今度助けてくださいね？',
      style: 'Playful'
    }),
    Object.freeze({
      zh: '啊，刚才偷偷看了一眼家计簿 App，数字顺眼得我都忍不住偷笑啦♪',
      ja: 'あ、さっきこっそり家計簿アプリ見ちゃいました♪ いい感じの数字でニヤけちゃうんですよねぇ～',
      style: 'Happy'
    }),
    Object.freeze({
      zh: '麻央前辈和莉波前辈今天也在温柔照顾大家呢，我也得加倍努力才对得起她们的期待！',
      ja: '麻央先輩も莉波先輩もホント優しいんですよねぇ。あたしも倍返しで頑張らなくちゃ！',
      style: 'Warm'
    }),
    Object.freeze({
      zh: '制作人，刚才是不是有点走神啦？快看看桌面上的ことね，自我肯定感互相充个电吧♪',
      ja: 'プロデューサー、今ちょっとぼーっとしてませんでした？ ほら、あたし見て元気チャージしてくださいよぉ♪',
      style: 'Playful'
    }),
    Object.freeze({
      zh: '消沉时间结束♪ 就算遇到难搞的事，ことね也是对危机习以为常的啦，一起冲吧！',
      ja: '落ち込むのしゅ～りょ～♪ こちとらピンチには慣れっこなんで、どーんと行きましょ！',
      style: 'Excited'
    })
  ]),
  quiet_report: Object.freeze([
    Object.freeze({
      zh: '制作人忙完啦？刚才安静的时候，ことね都帮你好好记下来咯♪',
      ja: 'プロデューサー、お疲れ様でーす♪ 静かにしてた間のメモ、ちゃーんと取っておきましたよぉ！',
      style: 'Warm'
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
 * 5-period time-of-day welcomes + 17:30-18:30 supermarket sale easter egg.
 */
export const WELCOME_BY_PERIOD = Object.freeze({
  morning: Object.freeze([
    Object.freeze({
      zh: '早上好呀制作人～♪ 今天也从夸奖世界第一可爱的ことね开始吧！',
      ja: 'おはようございまぁーす、プロデューサー♪ 今日も世界一可愛いあたしを褒めるとこから始めましょ！',
      style: 'Happy'
    }),
    Object.freeze({
      zh: '早安制作人！早饭好好吃了吗？空着肚子可没法大赚一笔哦♪',
      ja: 'おはようございまーす！ 朝ごはんちゃんと食べました？ お腹すいてたら稼げる仕事も逃しちゃいますよぉ♪',
      style: 'Warm'
    })
  ]),
  day: Object.freeze([
    Object.freeze({
      zh: '啊，制作人！欸欸，今天也要好好看着世界第一可爱的ことね哦～♪',
      ja: 'あ、プロデューサー！ ねえねえ、今日も世界一可愛いあたし、ちゃーんと見ててくださいよぉ～♪',
      style: 'Excited'
    }),
    Object.freeze({
      zh: '辛苦啦制作人！白天的日程安排得怎么样呀？有需要打气随时叫ことね哦♪',
      ja: 'お疲れ様でーす、プロデューサー！ 今日の予定、順調ですかぁ？ 応援が必要ならいつでも呼んでくださいねっ♪',
      style: 'Happy'
    })
  ]),
  evening: Object.freeze([
    Object.freeze({
      zh: '傍晚啦制作人～今天也辛苦了！晚饭想吃什么？ことね的拿手蛋包饭随时待命哦♪',
      ja: 'お疲れ様でーす、プロデューサー！ もう夕方ですねぇ。夜ごはん、あたし得意のオムライスとかどーです？♪',
      style: 'Warm'
    }),
    Object.freeze({
      zh: '呀，这个点超市差不多要贴特卖半价标签了吧！？制作人，特卖可是战争啊战争！！',
      ja: 'あ～～～～っ！！ この時間、スーパー特売タイムじゃんッ！ プロデューサー、特売は戦争ですから！！',
      style: 'Excited'
    })
  ]),
  night: Object.freeze([
    Object.freeze({
      zh: '晚上好呀制作人～今天忙了一整天辛苦啦！剩下的事慢慢收尾，别把自己逼太紧哦。',
      ja: 'こんばんは、プロデューサー。今日も一日お疲れ様でしたぁ♪ 無理しすぎないで、ぼちぼち片付けましょ？',
      style: 'Warm'
    }),
    Object.freeze({
      zh: '晚间充电时间♪ 制作人今天有没有发生什么想跟ことね吐槽的事呀？',
      ja: '夜の息抜きタイムでーす♪ 今日あったこと、なんでもあたしに聞かせてくださいよぉ～',
      style: 'Playful'
    })
  ]),
  late_night: Object.freeze([
    Object.freeze({
      zh: '制作人，都凌晨了还在熬呀……以前强行按着我休养一周的可是你哦！快去睡啦，不然明天我也给你切水果放桌边盯着你！',
      ja: 'プロデューサー、こんな時間まで起きてるんですかぁ……前はあたしを強制休養させたクセに！ ちゃんと寝てくださいね、ホントに！',
      style: 'Warm'
    }),
    Object.freeze({
      zh: '喂，熬夜可是偶像和制作人的大忌哦。把剩下的交给明天吧，ことね陪你一起关机休息好不好？',
      ja: 'もぉ、夜更かしは厳禁ですよ？ 残りは明日のプロデューサーに任せて、そろそろ休みましょ。お姉ちゃんとの約束ですからね？',
      style: 'Whisper'
    })
  ])
});

/**
 * Dual birthday easter eggs:
 *   - Kotone's official birthday: April 29 (04-29) [adv_startup_2025_bd-01_fktn-01]
 *   - Producer's birthday (configured MM-DD)       [adv_startup_2024_user-bd-01_fktn-01]
 */
export const BIRTHDAY_QUOTES = Object.freeze({
  kotone: Object.freeze([
    Object.freeze({
      zh: '哇～今天可是 4 月 29 日，世界第一可爱的ことね的生日哦♪ ……被制作人一直这样记挂着，我果然超受宠爱的呢，谢谢你♡',
      ja: 'わぁ～、今日は4月29日、世界一可愛いあたしの誕生日ですよぉ♪ ほんと、あたしって愛されてますね。ふふっ……ありがとうございますっ♡',
      style: 'Excited'
    }),
    Object.freeze({
      zh: '今天是ことね的生日哦制作人！虽然收贵重礼物会不好意思，但无限量的夸奖和蛋糕我就心怀感激地收下啦♡',
      ja: '今日はあたしの誕生日ですよぉプロデューサー！ 高いプレゼントは逆にビビっちゃうけど、ケーキと褒め言葉ならいくらでも大歓迎でーす♡',
      style: 'Happy'
    })
  ]),
  user: Object.freeze([
    Object.freeze({
      zh: '制作人～生日快乐呀♡ 虽然手头紧买不起特别贵的礼物……但今天特别由ことね亲手做拿手蛋包饭给你庆祝哦♡',
      ja: 'プロデューサぁ～♡ お誕生日おめでと～ございまぁ～す♪ 金欠で大したことはできないんですケド……今日は特別に手料理を振舞ってあげますっ♡',
      style: 'Excited'
    }),
    Object.freeze({
      zh: '今天是制作人的生日对吧♪ 平时一直被你照顾，今天换ことね加倍奉还——祝我最喜欢的制作人新的一岁也大赚特赚♡',
      ja: '今日はプロデューサーの誕生日ですよねっ♪ いつものお礼を倍返しする日なんで、ことねちゃんが全力でお祝いしまーす♡',
      style: 'Happy'
    })
  ])
});

/**
 * Canon one-panel micro-theatre bubbles for all 10 daily WebM animations.
 */
export const ACTION_MICRO_QUOTES = Object.freeze({
  peek_passbook: Object.freeze([
    Object.freeze({
      zh: '（偷偷刷家计簿 App）嗯哼哼～数字又好看了一点♪ 感觉努力被认可了呢……喂、不准偷看啦！',
      ja: 'むふふふ……通帳の数字、いい感じですねぇ～♪ ……って、プロデューサー覗き見禁止ですからねっ！',
      style: 'Playful'
    })
  ]),
  wrap_gift: Object.freeze([
    Object.freeze({
      zh: '丝带系紧一点～小不点们拆开的时候肯定又要抢成一团啦，嘿嘿♪',
      ja: 'リボンきゅっと結んで……ちびども、開けたら絶対大騒ぎするだろうなぁ。えへへ♪',
      style: 'Warm'
    })
  ]),
  fix_hairpin: Object.freeze([
    Object.freeze({
      zh: '唔，左边的珍珠发夹没歪吧？下次握手会戴哪款好呢，制作人帮我挑嘛～',
      ja: 'んー、サイドのヘアピンずれてないかな？ 今度の握手会どれがいいと思います、プロデューサー？',
      style: 'Shy'
    })
  ]),
  music_groove: Object.freeze([
    Object.freeze({
      zh: '哼哼～♪《世界一可愛い私》的 D 段我可算完全拿捏了！制作人要不要听我哼两句呀？',
      ja: 'ふんふん～♪『世界一可愛い私』のDメロ、もうバッチリなんですよぉ！ 聴いてくれます？',
      style: 'Happy'
    }),
    Object.freeze({
      zh: '《Yellow Big Bang！》的节拍超带感呀～脑子里全是闪闪发光的观众和金币呢♪',
      ja: '『Yellow Big Bang！』のリズム、ノリノリになっちゃいますねぇ～♪ 会場のキラキラ思い出しますっ！',
      style: 'Excited'
    })
  ]),
  caught_snacking: Object.freeze([
    Object.freeze({
      zh: '呜哇！？制、制作人！？偶尔一次解禁零食不算偷懒吧……分、分你一半行不行嘛！',
      ja: 'うひゃあ！？ プ、プロデューサー！？ たまには好きなの食べてもいいじゃないですかぁ……半分こしません？',
      style: 'Surprised'
    })
  ]),
  eat_onigiri: Object.freeze([
    Object.freeze({
      zh: '打工前抢到的特卖便利店饭团～省钱第一！不过下次一定给制作人做拿手蛋包饭哦♪',
      ja: '特売でゲットしたコンビニおにぎり～♪ 節約第一ですケド、今度プロデューサーにオムライス作りますからね！',
      style: 'Warm'
    })
  ]),
  eat_pudding: Object.freeze([
    Object.freeze({
      zh: '呼啊～累的时候来口打折小甜点瞬间复活♪ ……不过最安心的还是制作人切的水果块啦（小声）',
      ja: 'ふぁ～、疲れたときの甘いもの最高ぉ♪ ……でもホントは、プロデューサーのカットフルーツが一番好きカモ。',
      style: 'Happy'
    })
  ]),
  idol_wink_kiss: Object.freeze([
    Object.freeze({
      zh: '接好咯，ことね流·世界第一可爱粉丝福利～♪ ……喂，不许露出一副看穿我的表情啦！',
      ja: 'はいっ、我流・世界一可愛いファンサですよぉ～♪ ……って、ニヤニヤしないでくださいっ！',
      style: 'Happy'
    })
  ]),
  big_stretch: Object.freeze([
    Object.freeze({
      zh: '呼——超大伸个懒腰！消沉时间结束♪ 接下来也干劲 MAX 地冲吧！',
      ja: 'ふぅーーっ！ 落ち込むのしゅ～りょ～♪ さぁて、やる気マックスでいきますよぉ！',
      style: 'Warm'
    })
  ]),
  wave_glowstick: Object.freeze([
    Object.freeze({
      zh: '黄色的应援海最耀眼啦！大家的喜欢，ことね一定会用舞台加倍奉还回去哦♪',
      ja: '黄色のペンライト、めーっちゃ綺麗！ みんなの好き、ステージで倍返ししちゃいますからねっ♪',
      style: 'Excited'
    })
  ])
});

/**
 * Static pre-cacheable system voice lines (zero dynamic count interpolation -> 100% voice-pack hit).
 */
export const STATIC_SYSTEM_VOICES = Object.freeze({
  quiet_report: KOTONE_QUOTE_PAIRS.quiet_report[0]
});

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

function formatMonthDay(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${m}-${day}`;
}

export function normalizeBirthdayMmDd(raw) {
  const m = String(raw || '').trim().match(/^(\d{1,2})\s*[-/.月]\s*(\d{1,2})日?$/);
  if (!m) return '';
  const month = Number(m[1]);
  const day = Number(m[2]);
  if (!Number.isInteger(month) || !Number.isInteger(day) || month < 1 || month > 12 || day < 1 || day > 31) {
    return '';
  }
  return `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function getTimePeriod(date = new Date()) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const h = d.getHours();
  if (h < 5) return 'late_night';
  if (h < 9) return 'morning';
  if (h < 17) return 'day';
  if (h < 20) return 'evening';
  return 'night';
}

export function isEveningSaleWindow(date = new Date()) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const mins = d.getHours() * 60 + d.getMinutes();
  return mins >= 17 * 60 + 30 && mins <= 18 * 60 + 30;
}

/**
 * Picks a time-aware & birthday-aware welcome quote `{ text, voiceText, style, period, special, idx }`.
 * Priority: 04-29 Kotone birthday -> user's configured birthday -> 17:30-18:30 sale easter egg -> 5 periods.
 */
export function pickWelcomeQuote({ date = new Date(), userBirthday = '', language = 'zh', random = Math.random } = {}) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const lang = language === 'ja' ? 'ja' : 'zh';
  const mmdd = formatMonthDay(d);
  const normalizedUserBd = normalizeBirthdayMmDd(userBirthday);

  if (mmdd === '04-29') {
    const pool = BIRTHDAY_QUOTES.kotone;
    const idx = defaultBagPicker('birthday:kotone', pool.length);
    const entry = pool[idx];
    return { text: entry[lang], voiceText: entry.ja, style: entry.style, period: getTimePeriod(d), special: 'kotone_birthday', idx };
  }

  if (normalizedUserBd && mmdd === normalizedUserBd) {
    const pool = BIRTHDAY_QUOTES.user;
    const idx = defaultBagPicker('birthday:user', pool.length);
    const entry = pool[idx];
    return { text: entry[lang], voiceText: entry.ja, style: entry.style, period: getTimePeriod(d), special: 'user_birthday', idx };
  }

  const period = getTimePeriod(d);
  if (period === 'evening' && isEveningSaleWindow(d) && random() < 0.65) {
    const entry = WELCOME_BY_PERIOD.evening[1];
    return { text: entry[lang], voiceText: entry.ja, style: entry.style, period, special: 'evening_sale', idx: 1 };
  }

  const pool = WELCOME_BY_PERIOD[period] || KOTONE_QUOTE_PAIRS.welcome;
  const idx = defaultBagPicker(`welcome:${period}`, pool.length);
  const entry = pool[idx];
  return { text: entry[lang], voiceText: entry.ja, style: entry.style, period, special: null, idx };
}

/**
 * Picks a canon one-panel micro-theatre quote for one of the 10 daily WebM actions.
 */
export function pickActionMicroQuote(actionId, language = 'zh') {
  const pool = ACTION_MICRO_QUOTES[actionId];
  if (!Array.isArray(pool) || pool.length === 0) return null;
  const idx = defaultBagPicker(`micro:${actionId}`, pool.length);
  const entry = pool[idx];
  const lang = language === 'ja' ? 'ja' : 'zh';
  return {
    text: entry[lang],
    voiceText: entry.ja,
    style: entry.style,
    actionId,
    idx
  };
}

/**
 * Picks a paired offline whisper or sleep-mumble line with zero overlap against `welcome[0]`.
 */
export function pickLocalWhisper(language = 'zh', { sleeping = false, date = new Date(), userBirthday = '', random = Math.random } = {}) {
  const lang = language === 'ja' ? 'ja' : 'zh';
  if (sleeping) {
    return pickQuotePair('sleep_mumble', lang);
  }
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const mmdd = formatMonthDay(d);
  const normalizedUserBd = normalizeBirthdayMmDd(userBirthday);
  if (mmdd === '04-29' && random() < 0.45) {
    const entry = BIRTHDAY_QUOTES.kotone[defaultBagPicker('birthday:kotone', BIRTHDAY_QUOTES.kotone.length)];
    return { text: entry[lang], voiceText: entry.ja, style: entry.style, idx: 0 };
  }
  if (normalizedUserBd && mmdd === normalizedUserBd && random() < 0.45) {
    const entry = BIRTHDAY_QUOTES.user[defaultBagPicker('birthday:user', BIRTHDAY_QUOTES.user.length)];
    return { text: entry[lang], voiceText: entry.ja, style: entry.style, idx: 0 };
  }
  if (isEveningSaleWindow(d) && random() < 0.35) {
    const entry = WELCOME_BY_PERIOD.evening[1];
    return { text: entry[lang], voiceText: entry.ja, style: entry.style, idx: 1 };
  }
  return pickQuotePair('local_whisper', lang);
}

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
 * for background Irodori-TTS precaching and voice-pack alignment.
 * Always keeps `welcome` entries first (`entries[0].tag === 'welcome'`).
 */
export function getPrecacheQuoteEntries() {
  const orderedCategories = [
    'welcome',
    'pat',
    'shy_blush',
    'idle_wave',
    'pout',
    'coin',
    'wake',
    'sleep',
    'dangle',
    'dizzy',
    'edge_peek',
    'sleep_mumble',
    'sleep_refuse',
    'quiet_report',
    'local_whisper'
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

  for (const [period, entries] of Object.entries(WELCOME_BY_PERIOD)) {
    for (const entry of entries) {
      pushUnique(entry.ja, entry.style, `welcome_${period}`);
    }
  }

  for (const [who, entries] of Object.entries(BIRTHDAY_QUOTES)) {
    for (const entry of entries) {
      pushUnique(entry.ja, entry.style, `birthday_${who}`);
    }
  }

  for (const [actionId, entries] of Object.entries(ACTION_MICRO_QUOTES)) {
    for (const entry of entries) {
      pushUnique(entry.ja, entry.style, `action_${actionId}`);
    }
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
