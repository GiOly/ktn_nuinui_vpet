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
      zh: '啊，制作人！欸欸，今天也要好好看着超可爱的我哦～♪',
      ja: 'あ、プロデューサー！ ねえねえ、今日もちょー可愛いあたし、ちゃーんと見ててくださいよぉ～♪',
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
      zh: '等、等一下！这么直球夸我会让我真的信以为真的啦……好啦，让人害羞的夸奖到此为止！',
      ja: 'ちょ、ちょっとぉ！ そんな真っ直ぐ褒められたらホントに信じちゃうじゃないですかぁ……ハイッ、恥ずかしーの終わりっ！',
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
      zh: '呀吼～制作人！只要叫我一声，ことね随时都会冲过来哦♪',
      ja: 'やっほー、プロデューサー！ 呼んでくれたら、ことねちゃんいつでも駆けつけますよぉ♪',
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
      zh: '探头♪ 别忘了屏幕边边还有一只超可爱的ことね哦～',
      ja: 'ひょっこり♪ 画面の端っこにも、ちょー可愛いあたしがいますからね～',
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
      zh: '麻央前辈和莉波前辈平时都超温柔的呢～受了这么多照顾，我也得加倍努力回报回去才行！',
      ja: '麻央先輩も莉波先輩もホント優しいんですよねぇ～♪ いっぱいお世話になってるんで、あたしも倍返しで頑張らなくちゃ！',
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
      zh: '早上好呀制作人～♪ 今天也先从夸夸我开始充电吧！',
      ja: 'おはようございまぁーす、プロデューサー♪ 今日もまずは、あたしを褒めるとこから始めましょ！',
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
      zh: '啊，制作人！欸欸，今天也要好好看着超可爱的我哦～♪',
      ja: 'あ、プロデューサー！ ねえねえ、今日もちょー可愛いあたし、ちゃーんと見ててくださいよぉ～♪',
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
      zh: '制作人，都凌晨了还在熬呀……平时总管着我不让硬撑的明明是你！快去睡啦，真的！',
      ja: 'プロデューサー、こんな時間まで起きてるんですかぁ……いつもあたしには休めって言うクセに！ ちゃんと寝てくださいね、ホントに！',
      style: 'Warm'
    }),
    Object.freeze({
      zh: '真是的，熬夜可是大忌哦？剩下的交给明天的制作人吧，差不多该去睡啦。跟我约好了哦？',
      ja: 'もぉ、夜更かしは厳禁ですよ？ 残りは明日のプロデューサーに任せて、そろそろ休みましょ。あたしとの約束ですからね？',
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
      zh: '哇～今天可是 4 月 29 日，ことね的生日哦♪ ……我果然超受宠爱的呢，呼呼……谢谢你♡',
      ja: 'わぁ～、今日は4月29日、あたしの誕生日ですよぉ♪ ほんと、あたしって愛されてますね。ふふっ……ありがとうございますっ♡',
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
      zh: '制作人～生日快乐呀♡ 虽然手头紧买不起特别贵的礼物……但今天特别由ことね亲手下厨做拿手菜给你庆祝哦♡',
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
      zh: '唔呼呼～存折上的数字又好看了一点呢♪ ……喂、制作人不准偷看啦！',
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
      zh: '特卖抢到的便利店饭团～♪ 虽然省钱第一，但下次一定给制作人做拿手蛋包饭哦！',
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
      zh: '接好咯，ことね流·世界第一可爱粉丝福利～♪ ……喂，不许露出偷笑的表情啦！',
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
 * Rich PC-context-aware idle companion whispers (32 canonical Fujita Kotone zh/ja pairs).
 * Driven purely by local signals (time of day, weekday/weekend, season, session length,
 * return from away, battery state, memory load, multi-monitor, coarse foreground app category).
 * All lines are static bilingual pairs so 100% map 1:1 to native bundled fktn MP3 recordings.
 */
export const CONTEXT_WHISPER_QUOTES = Object.freeze({
  time_morning: Object.freeze([
    Object.freeze({
      zh: '早上的阳光好舒服呀～♪ 制作人，今天也要打起精神哦！ことね就在旁边给你加油呢！',
      ja: '朝の光、きもちいーですねぇ～♪ プロデューサー、今日も元気出していきましょ！ あたしが隣で応援してますからっ！',
      style: 'Happy'
    }),
    Object.freeze({
      zh: '刚起床是不是还有点犯困呀？先喝口热饮醒醒神，今天也一起大赚一笔吧♪',
      ja: '朝イチってまだちょっと眠いですよねぇ？ あったかいのでシャキッとして、今日もガッツリ稼ぎましょ♪',
      style: 'Warm'
    })
  ]),
  time_forenoon: Object.freeze([
    Object.freeze({
      zh: '趁上午脑子清醒，一口气把麻烦事清掉吧！想着中午那顿好的，冲呀制作人♪',
      ja: '午前中のうちに面倒なヤツ片付けちゃいましょ！ お昼ごはんを楽しみに、ファイトですよぉ♪',
      style: 'Happy'
    }),
    Object.freeze({
      zh: '盯——上午干活这么专注的制作人有点帅气嘛……好，ことね也得拿出专业偶像的气势才行！',
      ja: 'じーっ……朝から集中してるプロデューサー、ちょっとカッコいいかもぉ……よし、あたしも負けずに気合入れますっ！',
      style: 'Playful'
    })
  ]),
  time_lunch: Object.freeze([
    Object.freeze({
      zh: '咕噜……到午饭时间啦制作人！别光顾着忙忘了吃饭呀，要不要来份ことね牌特制蛋包饭？',
      ja: 'ぐぅ……お昼ごはんの時間ですよぉプロデューサー！ 仕事に夢中で抜いちゃダメですからね？ オムライスとかどーです？',
      style: 'Excited'
    }),
    Object.freeze({
      zh: '中午记得好好吃顿热乎的再眯一会儿哦，下午才有力气继续陪ことね大赚一笔嘛♪',
      ja: 'お昼はちゃんと食べてちょっと休んでくださいね？ 午後もあたしと一緒に稼ぐ体力、残しとかなくちゃですからぁ♪',
      style: 'Warm'
    })
  ]),
  time_afternoon: Object.freeze([
    Object.freeze({
      zh: '呼啊……下午这个点最容易犯困了呢。制作人要是眼皮打架了，随时叫ことね给你提提神哦♪',
      ja: 'ふぁぁ……午後のこの時間、眠くなっちゃいますよねぇ。眠気覚ましが必要なら、いつでもあたしを呼んでくださいよぉ♪',
      style: 'Playful'
    }),
    Object.freeze({
      zh: '下午茶时间到～♪ 累了的时候稍微补点甜食也算必要经费吧？只要不算太贵就完全过关哦♪',
      ja: 'おやつタイムでーす♪ 疲れたときの甘いものって必要経費ですよね？ 高すぎなければセーフってコトで♪',
      style: 'Happy'
    })
  ]),
  time_evening: Object.freeze([
    Object.freeze({
      zh: '已经傍晚啦～制作人今天一整天也辛苦咯！晚饭记得好好吃，不许随便糊弄过去哦！',
      ja: 'もう夕方ですねぇ～、プロデューサー今日も一日お疲れ様でーす！ 夜ごはん、ちゃんと食べてくださいよ？ 適当はダメですからねっ！',
      style: 'Warm'
    }),
    Object.freeze({
      zh: '傍晚超市特卖战马上打响！制作人手头的事收完尾，记得吃顿香喷喷的晚饭好好歇一歇哦♪',
      ja: '夕方のスーパー特売バトルの時間だぁ！ お仕事ひと段落したら、美味しい夜ごはん食べてゆっくりしてくださいねっ♪',
      style: 'Excited'
    })
  ]),
  time_night: Object.freeze([
    Object.freeze({
      zh: '晚上了节奏稍微放慢点嘛～喝杯热饮喘口气，慢慢来就行咯♪',
      ja: '夜はちょっとペース落としていいんですよぉ？ あったかいのでも飲みながら、一息つきましょ♪',
      style: 'Warm'
    }),
    Object.freeze({
      zh: '晚上像这样两个人慢悠悠待着，莫名觉得挺安心的呢……喂、制作人别偷笑啦！',
      ja: '夜にこうやって二人でのんびりしてるの、なんか落ち着きますねぇ……って、ニヤニヤしないでくださいよぉ！',
      style: 'Inner'
    })
  ]),
  time_late_night: Object.freeze([
    Object.freeze({
      zh: '制作人，已经超晚了哦？眼睛都要盯累了吧！快存个档差不多去睡啦！',
      ja: 'プロデューサー、もうすっごく遅い時間ですよ？ 目が疲れちゃいますってばぁ。ちゃんと保存してそろそろ寝てくださいね？',
      style: 'Warm'
    }),
    Object.freeze({
      zh: '嘘……深夜了我就小声点说哦。熬夜很伤身体的，剩下的交给明天的我们一起搞定吧？',
      ja: 'しーっ……夜中だから小声にしますねぇ。夜更かしは身体に毒なんで、続きは明日のあたしたちに任せましょ？',
      style: 'Whisper'
    })
  ]),
  day_monday: Object.freeze([
    Object.freeze({
      zh: '周一开工啦！虽然刚过完周末有点提不起劲……但有ことね陪着，这周也一定顺顺利利♪',
      ja: '月曜日スタートですねっ！ 休み明けはちょっとダルいですケド……あたしが一緒なら、今週もバッチリですよぉ♪',
      style: 'Excited'
    })
  ]),
  day_friday: Object.freeze([
    Object.freeze({
      zh: '耶！今天是周五啦制作人！再坚持最后一点点就到周末咯，今晚稍微加个小奖励不过分吧♪',
      ja: 'やったぁ！ 今日は金曜日じゃないですかプロデューサー！ あとひと踏ん張りで週末ですよぉ、今夜はちょっとだけご褒美アリですよね♪',
      style: 'Excited'
    })
  ]),
  day_weekend: Object.freeze([
    Object.freeze({
      zh: '周末啦制作人～♪ 难得的休息日就别绷着神经啦，放轻松慢悠悠歇一会儿吧！',
      ja: '週末ですねぇプロデューサー♪ せっかくのお休みなんですから、肩の力抜いてのんびりしましょっ！',
      style: 'Happy'
    }),
    Object.freeze({
      zh: '周末能像这样慢悠悠待在制作人身边，感觉真不错呢……啊真是的，刚才那句不算啦！',
      ja: '休日にプロデューサーのそばでのんびりできるの、なんかいい感じですねぇ……あ、もぉ、いまのナシっ！',
      style: 'Warm'
    })
  ]),
  season_spring: Object.freeze([
    Object.freeze({
      zh: '春风吹着暖洋洋的，晒太阳又不花一分钱稳赚不赔嘛～制作人有空也出去透透气哦♪',
      ja: '春の風ってぽかぽかして気持ちいいですねぇ～♪ お日さま浴びるのタダだし、プロデューサーもたまには息抜きしましょ！',
      style: 'Happy'
    })
  ]),
  season_summer: Object.freeze([
    Object.freeze({
      zh: '夏天好热呀……虽然空调电费让人心疼，但热倒了才最亏呢，制作人记得乖乖开空调补水哦！',
      ja: '夏ってほんと暑いですよねぇ……電気代は気になりますケド、無理して倒れたら損ですからちゃんと冷房つけてくださいねっ！',
      style: 'Playful'
    })
  ]),
  season_autumn: Object.freeze([
    Object.freeze({
      zh: '秋天凉丝丝的好舒服呀！一到食欲之秋满眼都是好吃的……不过偶像还是要小心别吃太多呢！',
      ja: '秋って涼しくていいですよねぇ！ 食欲の秋で美味しそうなものばっかり目につくんですケド……アイドルなんで食べすぎ注意っすね！',
      style: 'Warm'
    })
  ]),
  season_winter: Object.freeze([
    Object.freeze({
      zh: '冬天好冷呀～制作人的手冻僵没？感冒了才是最亏的事呢，快穿暖和点别着凉啦♪',
      ja: '冬はやっぱり寒いですねぇ～、プロデューサー手冷えてません？ 風邪ひいたら大損なんで、あったかくしてくださいねっ♪',
      style: 'Warm'
    })
  ]),
  pc_long_session: Object.freeze([
    Object.freeze({
      zh: '制作人已经连续在电脑前坐好久啦！快站起来活动活动肩膀和脖子，ことね陪你一起伸个大懒腰♪',
      ja: 'プロデューサー、もうずーっとパソコンの前じゃないですかぁ！ たまには立って肩回しましょ、あたしも一緒に背伸びしますからっ♪',
      style: 'Warm'
    }),
    Object.freeze({
      zh: '喂喂，一直盯着屏幕看眼睛要酸啦！稍微看看远处，或者免费看一眼超可爱的我充个电也行哦♪',
      ja: 'ちょっ、画面ばっかり見すぎですよぉ！ ちょっと遠く見るか、タダでちょー可愛いあたし見てチャージしてくださいっ♪',
      style: 'Playful'
    })
  ]),
  pc_return_idle: Object.freeze([
    Object.freeze({
      zh: '啊，欢迎回来制作人！刚才突然没影了，我都差点以为你把我扔这儿不管了呢……快夸夸乖乖等你的我啦♪',
      ja: 'あ、おかえりなさいプロデューサー！ 急にいなくなるから、置いてかれたかと思いましたよぉ……ちゃんと待ってたあたし、褒めてくださいねっ♪',
      style: 'Happy'
    })
  ]),
  pc_low_battery: Object.freeze([
    Object.freeze({
      zh: '呀！制作人，电脑电量快见底啦！快插上电源顺手保存一下，可别突然黑屏白忙活了哦！',
      ja: 'わわっ！ プロデューサー、パソコンの充電もうピンチですよぉ！？ 早くコンセント繋いで保存してくださいっ！',
      style: 'Surprised'
    })
  ]),
  pc_high_load: Object.freeze([
    Object.freeze({
      zh: '感觉电脑正在满负荷全力冲刺呢！制作人在跑什么厉害的大工程呀？ことね也帮你加油打气哦♪',
      ja: 'パソコンが全力ダッシュしてる感じしますねぇ！ すごい作業してるんですか？ あたしも隣で応援してますよぉ♪',
      style: 'Excited'
    })
  ]),
  pc_multi_monitor: Object.freeze([
    Object.freeze({
      zh: '制作人的多屏工作台好专业好帅气呀～宽敞得像大舞台一样，看着就让人兴奋呢♪',
      ja: 'プロデューサーのマルチモニター、プロっぽくてカッコいいですねぇ～♪ 広いステージみたいでワクワクしちゃいますっ！',
      style: 'Happy'
    })
  ]),
  app_coding: Object.freeze([
    Object.freeze({
      zh: '噼里啪啦干活的制作人真靠谱呀！虽然难懂的东西我看不懂啦……但制作人的话肯定没问题对吧♪',
      ja: 'カタカタ作業してるプロデューサー、すっごい頼もしいですぅ！ 難しいことはわかんないですケド……プロデューサーなら絶対大丈夫ですよねっ♪',
      style: 'Happy'
    })
  ]),
  app_music: Object.freeze([
    Object.freeze({
      zh: '制作人在听歌呀～♪ 歌单里有没有把ことね的歌放进去呀？我可是很期待的哦！',
      ja: '音楽聴いてるんですかぁ～♪ プレイリストにあたしの曲、ちゃーんと入ってますよね？ 期待しちゃいますよぉ！',
      style: 'Playful'
    })
  ]),
  app_office: Object.freeze([
    Object.freeze({
      zh: '哇，密密麻麻全是文字资料……我光是看着脑袋都要冒烟啦！制作人真厉害，弄完这段记得歇口气哦♪',
      ja: 'うわぁ、文字ばっかりの資料……あたし見ただけで頭パンクしそうですぅ！ プロデューサーほんとスゴイ、キリのいいとこで休んでくださいねっ♪',
      style: 'Warm'
    })
  ]),
  app_creative: Object.freeze([
    Object.freeze({
      zh: '哇，制作人在搞创作呀！不愧是一眼就相中ことね的制作人，审美眼光就是不一样呢♪',
      ja: 'わぁ、クリエイティブな作業中ですかぁ！ さすが、あたしを見出したプロデューサー、見る目ありますよねっ♪',
      style: 'Happy'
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

export function getWhisperTimeSlot(date = new Date()) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const mins = d.getHours() * 60 + d.getMinutes();
  if (mins >= 5 * 60 && mins < 9 * 60) return 'time_morning';
  if (mins >= 9 * 60 && mins < 11 * 60 + 30) return 'time_forenoon';
  if (mins >= 11 * 60 + 30 && mins < 13 * 60 + 30) return 'time_lunch';
  if (mins >= 13 * 60 + 30 && mins < 17 * 60) return 'time_afternoon';
  if (mins >= 17 * 60 && mins < 19 * 60 + 30) return 'time_evening';
  if (mins >= 19 * 60 + 30 && mins < 23 * 60) return 'time_night';
  return 'time_late_night';
}

export function getSeasonKey(date = new Date()) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const m = d.getMonth() + 1;
  if (m >= 3 && m <= 5) return 'season_spring';
  if (m >= 6 && m <= 8) return 'season_summer';
  if (m >= 9 && m <= 11) return 'season_autumn';
  return 'season_winter';
}

function pickFromContextTag(tag, lang) {
  const pool = CONTEXT_WHISPER_QUOTES[tag];
  if (!Array.isArray(pool) || pool.length === 0) return null;
  const idx = defaultBagPicker(`ctx:${tag}`, pool.length);
  const entry = pool[idx];
  return { text: entry[lang], voiceText: entry.ja, style: entry.style, contextTag: tag, idx };
}

/**
 * Picks a paired offline whisper or sleep-mumble line enriched with local PC context
 * (time slot, day of week, season, long active session, return from away, low battery,
 * memory load, multi-monitor, and coarse active app category).
 */
export function pickLocalWhisper(
  language = 'zh',
  { sleeping = false, date = new Date(), userBirthday = '', pcContext = null, random = Math.random } = {}
) {
  const lang = language === 'ja' ? 'ja' : 'zh';
  if (sleeping) {
    return pickQuotePair('sleep_mumble', lang);
  }
  const d = (pcContext?.date instanceof Date && !Number.isNaN(pcContext.date.getTime()))
    ? pcContext.date
    : (date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date());
  const mmdd = formatMonthDay(d);
  const normalizedUserBd = normalizeBirthdayMmDd(userBirthday);

  // 1. High-priority special events (birthdays, low battery, returning from away, long session, high load)
  if (mmdd === '04-29' && random() < 0.45) {
    const entry = BIRTHDAY_QUOTES.kotone[defaultBagPicker('birthday:kotone', BIRTHDAY_QUOTES.kotone.length)];
    return { text: entry[lang], voiceText: entry.ja, style: entry.style, contextTag: 'birthday_kotone', idx: 0 };
  }
  if (normalizedUserBd && mmdd === normalizedUserBd && random() < 0.45) {
    const entry = BIRTHDAY_QUOTES.user[defaultBagPicker('birthday:user', BIRTHDAY_QUOTES.user.length)];
    return { text: entry[lang], voiceText: entry.ja, style: entry.style, contextTag: 'birthday_user', idx: 0 };
  }
  if (pcContext?.lowBattery) {
    return pickFromContextTag('pc_low_battery', lang);
  }
  if (pcContext?.returnedFromAway) {
    return pickFromContextTag('pc_return_idle', lang);
  }
  if (pcContext?.longSession && random() < 0.65) {
    return pickFromContextTag('pc_long_session', lang);
  }
  if (pcContext?.highLoad && random() < 0.55) {
    return pickFromContextTag('pc_high_load', lang);
  }
  if (isEveningSaleWindow(d) && random() < 0.30) {
    const entry = WELCOME_BY_PERIOD.evening[1];
    return { text: entry[lang], voiceText: entry.ja, style: entry.style, contextTag: 'evening_sale', idx: 1 };
  }

  // 2. Build weighted context-aware pool for current moment + mix in classic Kotone everyday whispers
  const weightedTags = [];
  const timeTag = getWhisperTimeSlot(d);
  weightedTags.push(timeTag, timeTag, timeTag);

  const appCat = pcContext?.appCategory;
  if (appCat && CONTEXT_WHISPER_QUOTES[`app_${appCat}`]) {
    weightedTags.push(`app_${appCat}`, `app_${appCat}`);
  }

  const dow = d.getDay();
  const h = d.getHours();
  if (dow === 0 || dow === 6) {
    weightedTags.push('day_weekend', 'day_weekend');
  } else if (dow === 1 && h >= 8 && h < 18) {
    weightedTags.push('day_monday');
  } else if (dow === 5 && h >= 14 && h < 22) {
    weightedTags.push('day_friday');
  }

  weightedTags.push(getSeasonKey(d));
  if ((pcContext?.displayCount || 1) >= 2) {
    weightedTags.push('pc_multi_monitor');
  }
  weightedTags.push('__classic__', '__classic__', '__classic__');

  const pickedSlot = weightedTags[Math.floor(random() * weightedTags.length)] || '__classic__';
  if (pickedSlot !== '__classic__') {
    const ctxHit = pickFromContextTag(pickedSlot, lang);
    if (ctxHit) return ctxHit;
  }
  const classic = pickQuotePair('local_whisper', lang);
  return classic ? { ...classic, contextTag: 'local_whisper' } : null;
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

  for (const [ctxKey, entries] of Object.entries(CONTEXT_WHISPER_QUOTES)) {
    for (const entry of entries) {
      pushUnique(entry.ja, entry.style, `ctx_${ctxKey}`);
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
