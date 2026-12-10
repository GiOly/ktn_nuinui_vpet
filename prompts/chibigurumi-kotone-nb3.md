# 藤田ことね（ちびぐるみ私服版 `casl-0000`）Nano Banana 3 素材生成配方

> 本配方严格对齐 `D:\Data\Source\gakumas` 中的官方立绘（`00-full__img_chr_fktn_00-full.png`、`00-bustup__img_chr_fktn_00-bustup.png`）与模型贴图（`mdl_chr_fktn-casl-0000_body`），确保ちびぐるみ娃娃一眼可辨、全套姿态高度统一。

---

## 1. 角色与画风锁定词（Master Style Block）

所有姿态生成时，**务必传入官方立绘参考图**（`00-full__img_chr_fktn_00-full.png` 与 `00-bustup__img_chr_fktn_00-bustup.png`），并根据你想制作的皮肤风格选用对应的画风参考与锁定词：

### 风格 A（默认 `skins/casual/`）：`gemini-chan` / `dsh-pet` 日系 2D 二次元二头身 Q 版插画风
- **画风参考图**：`reference/gemini-chan-antigravity-pet/assets/states/idle_01.png`
- **画风与比例**：Crisp 2D Japanese anime chibi desktop pet illustration (pure 2D digital anime art, NOT 3D, NOT fabric plush photo), ~2-head-tall adorable chibi proportions, clean colored warm-brown lineart, silky luminous cel/soft-painted anime hair highlights, jewel-like sparkling anime eyes, soft peach cheek blush, crisp delicate clothing folds, NO cat ears, NO animal tail, NO keychain/ball-chain.

### 风格 B（可选皮肤 `skins/plush/`）：实物绒毛ちびぐるみ风
- **娃型与比例**：Authentic Bandai Spirits **Chibigurumi (ちびぐるみ)** Japanese prize plush doll, chibi plush proportions (large round head ~1:1.1 head-to-body ratio), soft short-pile velboa plush fabric, subtle stitched fabric seams, cute stubby plush arms and legs, **clean smooth plush head with NO ball chain, NO keychain strap, NO hanging loop on top**.
- **发型与头饰**：Soft pale honey-blonde plush hair with fluffy curled bangs, **two low fluffy braided twin-tails** hanging down the sides, **small dark charcoal-brown ribbon bows** tied at the top of each braid below the ears, and **two tiny white pearl hairpin clusters** clipped on her left bangs (viewer's right).
- **五官刺绣**：Cute embroidered glossy plush eyes in **warm golden-amber gradient** (rich warm brown upper iris to glowing amber-gold lower iris with bright white star highlights), soft embroidered peach-pink cheek blush.
- **私服造型（`casl-0000`）**：
  - Oversized 90s color-block zip-up windbreaker worn open: **mint aqua (`#88EBDC`)** sleeves and lower panels, **pastel lilac (`#D79CE0`)** diagonal chevron stripe, **cream white (`#FAF8F2`)** upper panels, purple-striped mint cuffs.
  - Butter-yellow (`#F9C862`) inner crewneck sweatshirt with coral-red cursive **`Spring`** print on chest.
  - Short **purple-indigo tartan plaid pleated skirt**, white ribbed plush socks, chunky yellow-orange & white plush sneakers.
- **背景与打光（防薄荷绿误抠）**：
  - **纯品红背景 `#FF00FF`（Flat solid `#FF00FF` chroma magenta studio backdrop）**，完全无地面投影、无渐层、无道具杂物、正面柔和漫射棚光（禁止绿色背景色溢出到薄荷绿外套）。
  - 角色居中完整入画（头顶留白 ~12%，脚底留白 ~10%，切勿裁切麻花辫或鞋底）。

---

## 2. 核心姿态提示词清单（10~12 张即可跑通全套玩法）

| 文件名 (`raw/`) | 状态说明 | 姿态与表情差异词 |
| --- | --- | --- |
| `idle.png` | 默认待机（定妆母版） | Full-body front-facing standing Chibigurumi plush, cheerful confident cat-like `:3` smile, gentle relaxed plush arms at sides |
| `idle_blink.png` | 自然眨眼 | Exact same standing pose as `idle.png`, both embroidered eyes gently closed in happy curved arcs (`^ ^`), sweet smile |
| `walk.png` | 散步漫游 | Playful little stepping pose facing slightly right, one stubby sneaker lifted forward, swinging plush arms cheerfully, bright smile |
| `happy_pat.png` | 摸头开心 | Eyes squinted happily in joyful crescents (`^ ^`), extra rosy pink blush on cheeks, both stubby arms raised happily, open beaming smile |
| `pout.png` | 连戳鼓腮吐槽 | Cute grumpy pout expression, slightly furrowed eyebrows, puffed blushing cheeks, tiny inverted frown mouth, hands on hips |
| `dangle.png` | 直接抓身子拎起 | Held mid-air pose, surprised wide amber eyes, tiny cute `"o"` mouth, stubby arms flailing slightly out and stubby legs dangling downward |
| `bounce_dizzy.png` | 甩抛撞墙晕乎乎 | Cute dizzy spiral embroidered eyes (`@_@`), wobbly open mouth, slightly slumped sitting plush pose with feet sticking forward |
| `edge_peek.png` | 屏幕边缘探头 | Leaning playfully to the side peeking out with curious sparkling amber eyes, one stubby hand raised near cheek |
| `sleep_loop.png` | 睡觉打盹 | Cozy curled sitting plush pose, head tilted gently down, peacefully closed sleeping eyes, calm tiny mouth, arms tucked softly |
| `coin_sparkle.png` | 🪙 闪亮金币诱饵 | Super excited expression, giant sparkling 4-point gold stars embroidered inside her amber eyes, wide happy open mouth, leaning eagerly forward with stubby hands reaching out |
| `idol_cheer.png` | ✨ 应援荧光棒 | Signature Fujita Kotone idol pose! Playful cute wink (one eye closed, one sparkling amber eye), one stubby hand near eyebrow doing a tiny peace sign / wave, other arm out cheerfully, radiant idol grin |
| `work_focus.png` | 认真打工/编程联动 | Determined focused cute expression, slight confident grin, one stubby fist raised in a cheering "ganbatte" pose |

---

## 3. 一键后处理与导入命令

将 Nano Banana 3 生成的原始 PNG 放入项目根目录的 `raw/` 文件夹（例如 `raw/idle.png`），然后执行：

```powershell
# 1. 自动抠底（保护薄荷绿外套）+ 居中/地面线归一化 -> 输出到 skins/casual/assets/
npm run assets:process -- --input raw --output skins/casual/assets --size 512

# （可选）如果生成的是 2x2 / 3x3 多姿态图集，先切分再自动处理：
npm run assets:slice -- --input raw/sheet.png --cols 2 --rows 2 --names idle,happy_pat,pout,dangle --output raw

# （可选）如果后续准备了透明序列帧目录，打包为 VP9-Alpha WebM 无缝升级动画：
npm run assets:webm -- --input raw/frames_idle --output skins/casual/assets/idle.webm --fps 12
```
