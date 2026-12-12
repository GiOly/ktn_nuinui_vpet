<div align="center">

<img src="src/renderer/assets/gakumas/fktn-banner.webp" alt="Fujita Kotone Banner" width="760" />

# ✦ ktn_nuinui_vpet · 藤田ことね桌面陪伴宠物 ✦

**面向 Windows 的《学园偶像大师（学園アイドルマスター）》藤田ことね专属高质感桌面伴侣**  
*初星学园原生 UI 美学 · 单 Canvas 零过渡感动画引擎 · 68 条离线原生 `fktn` 配音 · 最新时间线灵魂角色卡*

[![Release](https://img.shields.io/github/v/release/GiOly/ktn_nuinui_vpet?style=flat-square&color=F8C112&labelColor=2B3548&label=Release)](https://github.com/GiOly/ktn_nuinui_vpet/releases/latest)
[![Platform](https://img.shields.io/badge/Platform-Windows%20x64%20Portable-2DC6E0?style=flat-square&labelColor=2B3548)](https://github.com/GiOly/ktn_nuinui_vpet/releases/latest)
[![Electron](https://img.shields.io/badge/Electron-35%20ESM-47848F?style=flat-square&labelColor=2B3548)](https://www.electronjs.org/)
[![Voice Pack](https://img.shields.io/badge/Offline%20Voice-68%20Native%20fktn%20MP3s-FF8C24?style=flat-square&labelColor=2B3548)](#voice-engine)
[![Animations](https://img.shields.io/badge/VP9--Alpha-30%20Seamless%20WebMs-F8C112?style=flat-square&labelColor=2B3548)](#seamless-engine)
[![Tests](https://img.shields.io/badge/Tests-91%2F91%20Passing-34C77B?style=flat-square&labelColor=2B3548)](#architecture)

[**⬇ 直接下载 v0.3.7 免安装绿色版 (Windows x64)**](https://github.com/GiOly/ktn_nuinui_vpet/releases/latest) · [**✦ 核心亮点**](#highlights) · [**🎮 交互与快捷键**](#controls) · [**🛠️ 快速开始**](#quickstart)

</div>

---

## ✦ 实机动态预览

<div align="center">
  <img src="docs/showcase/kotone-motion-reel.gif" alt="ことね全动态透明动画实录" width="860" />
  <br />
  <sub>实录节选：偶像飞吻营业（<code>idol_wink_kiss</code>）· 偷偷刷存折（<code>peek_passbook</code>）· 吃奖励布丁（<code>eat_pudding</code>）· 挥舞应援荧光棒（<code>wave_glowstick</code>）</sub>
</div>

<br />

<div align="center">
  <img src="docs/showcase/ui-stage.png" alt="初星 6 键智能星环与 Commu 双层气泡" width="820" />
  <br />
  <sub>桌面主舞台：右键原地展开<b>初星 6 键智能星环</b>（自动避边翻转）＋ <b>Commu 双层反差气泡</b>（主台词 + 延迟浮现内心独白 + 一键重播原声）</sub>
</div>

<br />

<table>
  <tr>
    <td align="center" width="44%">
      <img src="docs/showcase/ui-chat.png" alt="HATSUBOSHI TALK 独立对话窗" width="360" />
      <br />
      <sub><b>HATSUBOSHI TALK · 独立联络窗</b><br />SSE 流式对话 · 贴图看图 · 表情包联动 · 单句原声重播</sub>
    </td>
    <td align="center" width="56%">
      <img src="docs/showcase/ui-settings.png" alt="PRODUCER DESK 3 栏设定中心" width="480" />
      <br />
      <sub><b>PRODUCER DESK · 3 栏陪伴设定中心</b><br />3 档存在感模式 · 全屏/会议自动静默 · 角色卡与双轨语音调校</sub>
    </td>
  </tr>
</table>

---

## ✦ 设计哲学：纯净、克制、有灵魂的桌宠陪伴

相比功能堆砌却容易打扰工作的传统工具型桌宠，**`ktn_nuinui_vpet` 做了彻底的减法与深度的体验跃迁**：

- **零冗余负担**：不塞天气、待办、余额或花哨工具箱，把全部打磨精力倾注在**动画丝滑度、角色还原度、语音表现力与「不打扰」的陪伴边界**上。
- **开箱即用**：内置全部 **30 段精修 VP9-Alpha 透明动画** 与 **68 条本地离线 `fktn` 原生配音**，解压即玩，不联网、不装 Python、无 GPU 也能零延迟享受到完整原声互动。
- **原生《学マス》视觉基因**：提取自初星学园视觉体系的日光纯白（`#FFFFFF`）、冰银描边（`#D8E2EC`）、ことね应援黄（`#F8C112`）与橘金主按钮，全程**零 `backdrop-filter` / 零软件模糊开销**，低占流畅。

---

<a id="highlights"></a>
## ✦ 核心亮点

### 一、《学园偶像大师》原生 UI / UX 交互体系

- **初星 6 键智能星环（Star Ring）**：右键点击ことね原地展开 200° 弧形快捷星环（对话 / 碎碎念 / 2×2 招牌动作抽屉 / 3 档存在感切换 / 睡觉唤醒 / 打开设定 + 右下角 `[⋯]` 完整原生菜单兜底），靠屏边自动镜像或下翻防裁切，移开自动收拢恢复鼠标穿透。
- **Commu 双层反差气泡**：压边 `[✦ ことね]` 铭牌 + 原声波形徽章；自动拆分括号里的「小声内心独白」，延迟 `+160ms` 在星芒分割线下浮现淡紫虚线心声区，完美还原ことね的嘴硬反差感；支持播完后点击气泡角标一键重听。
- **3 档存在感模式 + 无感防打扰**：
  - `ACTIVE 活跃陪伴`：完整日常微剧场、物理互动与语音陪伴；
  - `FOCUS 专注伴读`：自动小跑至屏边安静贴边探头守望（不主动发声，悬停探头打招呼）；
  - `QUIET 彻底免打扰`：一键静默所有气泡与声音，且自动识别**全屏游戏 / 视频 / 会议软件（Zoom、Teams、腾讯会议、OBS、PowerPoint）**自动降置顶静默，离开 3 秒后轻柔恢复并汇总待读消息。
- **5 时段问候 + 原作生活彩蛋**：早/昼/傍晚/夜/深夜 5 档问候、**17:30–18:30 超市半价特卖战争彩蛋**、**4 月 29 日ことね生日** 与 **制作人自定义生日**专属祝福。

---

<a id="seamless-engine"></a>
### 二、全动画「零过渡感」无缝衔接引擎

为了让每一次切换看起来都像**活体 Live2D / Spine** 而非“视频拼接”，项目在资产、合成、物理与编排 4 层完成了全栈改造：

| 层级 | 关键技术方案 | 实测效果 |
| :--- | :--- | :--- |
| **Wave 1 · 资产像素与关键帧精修** | 全库 40 段 WebM 统一 BT.709 色彩标签与 `alpha ≤ 3 → 0` 去噪；全库加密关键帧（通用 `500ms` / 15 段核心交互 **`250ms` `-g 6`**）；35 段站立闭环首尾向 `idle[0]` 渐进锁定；专项修复 `walk_left` 翻脸硬切、`whisper_2` 1.24× 推进、`work_thinking` 托腮循环、`idle_blink.png` 色差，新增左额发夹精准复原的独立 **`edge_cling_left`** 左贴边资产。 | 站立首尾收敛 **`IoU ≥ 0.9988`**；睡眠三段与思考 `holdLoop` **`IoU = 1.0000`**；最大 I 帧间隔 `5333ms → ≤500ms`；活跃 29 段总重 `49.63 MB` 全量驻留内存。 |
| **Wave 2 · 单 Canvas 3 槽热合成** | WebM 与预解码 `ImageBitmap` PNG 统一走单 Canvas 舞台；3 槽热解码池（`active` + `predicted` + `hotInterrupt`）+ **52MB 异步 Blob LRU 缓存**，废除 `display:none` 解码挂起；Canvas 内置 `flipX` 彻底杜绝跨镜像旧帧反贴；`loop:true` 改走双缓冲无缝轮转；**三档接缝策略**：对齐循环/跨镜像走 **`cut` (0ms)**、突发打断走 **`kinetic` (0ms + 物理微弹性掩蔽)**、近姿态收尾走 **`live` (≤33ms 双活直混)**。 | **0 帧**四眼/双辫半透明鬼影；待机预泊 `dangle@1.25s`、悬空预泊落地点，起拎/松手零阻塞；CPU 隐藏层滤镜开销直降 ~70%。 |
| **Wave 3 · 物理连续性与 39 拍 Beats** | **拖拽等高查表松手**消除短拖反升 37px，延迟至 `6.92s` 触地同步触发 Q 弹压缩 + 阴影高度渐显 + 速率指数平滑；抛掷全程锁 `dangle`，空中撞墙延迟至落地停稳触发 `bounce_dizzy`；校准 `walk` 真实迈步相位 (`leadSec=1.38 / tailSec=0.88`) + 线性步速 + 60Hz 亚像素平移；退边锁 `edgeExitSide` 支点根除 35px 瞬移；**17 项动作 39 拍时间轴 Beats**（`prop_pop` / `brake_dust` / `sweat` / `3200ms dizzy_star`）踩点触发；1400ms 连点 Combo 吸收与反 6 秒节拍器微扰。 | 告别 `t=0` 粒子空放与连点卡死起手帧；AI 独立聊天窗与快捷聊全程打通 `work_thinking` 零空窗开口。 |

<details>
<summary><b>✦ 展开查看全量 29 项活跃动画与微剧场清单</b></summary>

| 分类 | 动作 ID | 中文名称 | 核心编排与衔接亮点 |
| :--- | :--- | :--- | :--- |
| **基础循环** | `idle` / `walk` / `walk_left` / `turn` | 待机呼吸 / 向右小跑 / 向左小跑 / 转身跳 | 无镜像双侧行走（发夹全程保真）；`leadSec=1.38 / tailSec=0.88` 60Hz 亚像素平移；待机连播上限 2 次 + 微速扰动 |
| **触摸与情绪** | `happy_pat` / `shy_blush` / `pout` / `idle_wave` / `coin_sparkle` | 摸头跃动 / 害羞捂脸 / 鼓腮吐槽 / 元气挥手 / 两眼放光 | `-g 6` 交互直入点（`0.25s / 0.50s`）秒速起势；1400ms 连点 Combo 吸收渐进弹性压扁，4 连击升级鼓腮 |
| **物理与贴边** | `dangle` / `bounce_dizzy` / `edge_peek` / `edge_cling` / `edge_cling_left` | 悬空晃悠 / 晕乎乎 / 探头张望 / 右贴边 / 左贴边 | 悬空 `[4.0, 6.0]` 零跳循环 + 等高映射落地；空中撞墙延迟落地眩晕；左右独立发夹贴边资产 + 退边支点锁 |
| **三段睡眠** | `sleep_start` → `sleep_loop` → `sleep_wake` | 入睡 → 安睡循环 → 伸懒腰唤醒 | 三段接缝 `IoU = 1.0000`；免受语速拉快；`sleep_start ≥ 2.2s` 取消平滑起身；睡中轻拍温柔微压 |
| **AI 思考与对话** | `work_thinking` / `whisper_1` / `whisper_2` | 托腮思考 / 托腮碎碎念 / 敲屏幕呼唤 | `work_thinking` `holdLoop: [2.75, 4.75]` 零跳循环；等 TTS 期间零空窗直切开口；长语音剩 `>2.8s` 无缝接力 |
| **10 种日常微剧场** | `idol_wink_kiss` · `wave_glowstick` · `peek_passbook` · `fix_hairpin` · `big_stretch` · `music_groove` · `eat_pudding` · `eat_onigiri` · `caught_snacking` · `wrap_gift` | 飞吻 / 荧光棒 / 偷看存折 / 补发夹 / 伸懒腰 / 听歌 / 吃布丁 / 特卖饭团 / 偷吃抓包 / 包礼物 | 全量配置 `trimOutSec` 裁去僵直尾停 + 时间轴 Beat 调度（道具登场/高潮/退场精准触发 `prop_pop`/`yen`/`heart`/`sweat` 等微粒）+ 道具动作锁定视角防地倾 |

</details>

---

<a id="voice-engine"></a>
### 三、4 层离线优先语音与音画同步引擎

```mermaid
flowchart LR
  U["互动 / 气泡 / AI 回复"] --> L0{"Layer 0\n内置 68 条 fktn 离线原声包"}
  L0 -- "0ms 100% 命中" --> P["音画时长锁相播放\n[0.86x ~ 1.15x] 平滑变速 + 长语音接力"]
  L0 -- "动态 AI 文本" --> L1{"Layer 1\n本地 Irodori-TTS v5 (fktn)"}
  L1 -- "12 档情绪直出" --> P
  L1 -- "离线可选" --> L2["Layer 2 / 3\nNode 原生 Edge-TTS / SAPI 回退"] --> P
```

- **68 条全内置台词 100% 原生离线 `fktn` 配音**：每一条欢迎语、摸头、害羞、鼓腮、拎起、眩晕、入睡/梦话/拒醒、贴边、日常碎碎念与 10 种微剧场均由本地 CUDA Irodori-TTS v5（`fktn` 声线）独立录制并清除跨句别名，搭配自适应语速与静音段裁剪，**无网无显卡依然 0ms 瞬时出声**。
- **严格 1 句台词 = 1 个情绪一致的动画**：彻底分离「摸头开心 (`pat`)」与「被夸害羞 (`shy_blush`)」语料池，按 12 档 `STYLE` 自动映射匹配动作；支持自然区间 **`[0.86x, 1.15x]` 语音时长锁相**，长语音自动无缝接力 `whisper_1/2`，气泡始终等待语音播完再优雅退场。
- **可选一键拉起本地 Irodori-TTS 服务**：若本机部署了 Irodori-TTS（`fktn` 模型），动态 AI 聊天也可实时发出 12 档情绪的ことね日语原声（中字日配），并内置防孤儿进程守护。

---

### 四、最新时间线 · 藤田ことね精炼角色卡与 AI 对话

- **对齐《学マス》官方档案与解包语料**：内置 [DEFAULT_KOTONE_PERSONA](src/core/constants.mjs) 精炼完整角色卡——涵盖官方档案与初星女子寮日常坐标、最新成熟期心境（弱气与自爱共生、唱功已磨砺成武器、升华后的爱钱哲学与粉丝第一天职观、清醒克制的恋爱弱者）、`あたし` 第一人称红线与三档语感切换、7 句原声语感锚点及 6 条 If-Then 条件反射脚本，**不含具体剧情剧透与强制他角绑定**，并辅以 4 组经典 Few-Shot 与按需触发的零静默开销 World-Info。
- **旧版人设无感自动升级 & 自由定制**：更新后自动把未改动过的旧默认人设平滑升级至最新版，绝不覆盖用户自定义人设；设置页提供「恢复默认人设」一键按钮。
- **多模型兼容 & 流式体验**：原生支持 DeepSeek、OpenAI、Gemini、本地 Ollama 等任意 OpenAI-Compatible 接口，支持 SSE 实时流式输出（自动隐藏 `<think>` 与 `[JA:][STYLE:][ACTION:][MEME:]` 控制标签）、粘贴/拖入图片识图、轮次记忆与单轮删除。

---

<a id="controls"></a>
## 🎮 交互手感与快捷键速查

| 操作方式 | 触发效果 |
| :--- | :--- |
| **左键单击 / 连点** | 分区摸头与害羞互动；1.4 秒内同档连点触发弹性 Combo 吸收不卡起手，3 连羞爆、4 连鼓腮吐槽 |
| **左键按住拖拽** | 像素级 Alpha 精准抓身拎起，阻尼弹簧跟随 + 速度倾角；松手按实时高度平滑放下落地回弹 |
| **快速甩手 / Shift+左键或中键拉弓** | 惯性抛掷（多屏自由穿梭 + 墙面/地面弹性反弹，高能撞击落地触发眩晕）与**弹弓蓄力发射** |
| **拖至屏幕左右边缘** | 自动进入左右独立贴边探头（发夹不镜像），鼠标靠近探头挥手，移开自动回缩 |
| **右键点击ことね** | 原地展开 **初星 6 键智能星环**（`Shift + 右键` 或点右下 `[⋯]` 打开完整原生菜单） |
| **悬停ことね时单键** | `T` / `L` 原地弹出快捷聊 · `S` / `Z` 切换入睡/唤醒 · `W` 随机小跑散步 |
| **全局快捷键（可自定义）** | `Ctrl+Shift+K` 显示/隐藏 · `Ctrl+Shift+C` 快捷对话 · `Ctrl+Shift+Q` 切换静默 · `Ctrl+Shift+P` 鼠标穿透 |

---

<a id="quickstart"></a>
## 🛠️ 快速开始与打包构建

### 方式一：直接下载免安装绿色版（推荐）

1. 前往 [**Releases 最新版本**](https://github.com/GiOly/ktn_nuinui_vpet/releases/latest) 下载 `ktn-pet-v0.3.7-win-x64-portable.zip`（约 171 MB）。
2. 将压缩包**完整解压**至任意文件夹，双击 **`ktn-pet.exe`** 即可启动（零依赖，无需 Node.js；若 Windows 弹蓝色 SmartScreen 提示，点「更多信息 → 仍要运行」）。
3. **内置一键增量热更新（`v0.3.5+`）**：后续发版无需重下 170 MB 压缩包，直接在右键菜单或设置页点击更新即可（仅下载变动文件，通常仅 1~3 MB，3 秒重启原位升级，自动校验 SHA-256 并完整保留全部配置与聊天记录）。
4. 如需开启 AI 自由聊天，右键ことね → 设置（`PRODUCER DESK`）→ **对话与人设**，填入 DeepSeek / OpenAI 等兼容 API Key 即可。
   - *便携数据模式*：在 `ktn-pet.exe` 同级新建空文件夹 `data/`，配置与聊天记录会自动写入 `data/`，实现 U 盘随身携带。

### 方式二：从源码运行与自行打包

> 环境要求：Windows 10/11 (x64) + Node.js >= 22

```powershell
# 1. 克隆仓库
git clone https://github.com/GiOly/ktn_nuinui_vpet.git
cd ktn_nuinui_vpet

# 2. 安装依赖（国内网络可选指定 Electron 镜像）
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
npm install

# 3. 启动桌面宠物
npm start

# 4. 运行全套 91 项自动化测试
npm test

# 5. 构建免安装便携版目录与 ZIP（输出至 dist/）
npm run build:portable
```

<details>
<summary><b>🎙️ 进阶：接入本地 Irodori-TTS v5 实现 AI 动态对话实时ことね原声</b></summary>

1. 本地启动加载了 `fktn` 模型的 Irodori-TTS 服务（默认监听 `http://127.0.0.1:5000`）。
2. 打开设置 → **语音与音效**，保持语音引擎为 `Irodori-TTS`，确认服务地址与模型名 `fktn`，点击 **检测服务状态** 即可。
3. 开启「自动启动 Irodori 服务」并配置 Python 与服务脚本路径后，桌宠启动时将自动托管拉起并在退出时安全清理子进程。
4. 如需基于自定义台词重建内置离线原声包，可运行：`node scripts/build-voice-pack.mjs`。

</details>

---

<a id="architecture"></a>
## 📂 自动化测试与架构目录

项目采用严格分层的纯 ESM 架构（`core` 零 Electron 依赖、可纯 Node 测试），内置 **15 个测试套件共 91 项自动化回归测试**（覆盖全量 WebM `ffprobe` 关键帧/BT.709 校验、单 Canvas 合成器、状态机、多屏物理、双轨语音、AI SSE 流式解析、SHA-256 增量热更新与安全红线契约）：

```text
ktn_nuinui_vpet/
├── src/
│   ├── core/                  # 纯核心逻辑（零 Electron 依赖）
│   │   ├── constants.mjs      #   默认配置、动作标签与最新时间线ことね精炼角色卡
│   │   ├── state-machine.mjs  #   状态机、语速锁相、抛掷延迟眩晕、连点吸收与长语音接力
│   │   ├── physics.mjs        #   过阻尼弹簧拖拽、多屏抛掷反弹、连续压扁与贴边支点锁
│   │   ├── quotes.mjs         #   68 条双语台词池、5 时段问候、超市特卖与双生日彩蛋
│   │   ├── bubble-parser.mjs  #   Commu 双层反差内心独白解析器
│   │   ├── animation-scheduler.mjs # 权重调度与防 6s 节拍器连续待机守卫
│   │   ├── skin-loader.mjs    #   皮肤元数据透传与安全路径沙盒校验
│   │   └── hit-test.mjs & menu-builder.mjs
│   ├── main/                  # Electron 主进程与后台服务
│   │   ├── index.mjs          #   窗口生命周期、IPC 桥接、思考态广播与全局快捷键
│   │   ├── config-store.mjs   #   原子持久化、旧默认人设无感升级、损坏备份与便携模式
│   │   ├── window-manager.mjs & display-geometry.mjs & dpi.mjs
│   │   └── services/          #   ai-service / voice-service / irodori-manager / edge-tts-native / quiet-mode / notify-service
│   └── renderer/              # 渲染层（严格 CSP · 零软件模糊）
│       ├── anim-player.mjs    #   单 Canvas 统一舞台、3 槽热池、52MB Blob 缓存与三档接缝混合
│       ├── app.mjs            #   桌宠主循环、等高松手、时间轴 Beat 调度与物理联动
│       ├── star-ring.mjs      #   初星 6 键智能星环几何解算与动画
│       ├── particles.mjs & sfx.mjs
│       ├── gakumas-theme.css & styles.css
│       └── index.html / chat.html / settings.html / quick-chat.mjs
├── skins/casual/              # 私服ことね全动态皮肤（30 段精修 WebM + 表情包 + skin.json Beats）
├── voice-pack/                # 68 条离线原生 fktn MP3 原声包与 manifest.json
├── scripts/                   # build-portable.mjs / build-voice-pack.mjs / create-shortcut.mjs
├── docs/showcase/             # README 实机截图与动态合集 GIF
└── tests/                     # 15 套共 91 项端到端回归测试（node --test）
```

---

## ⚖️ 鸣谢与免责声明

- 本项目为《学园偶像大师（学園アイドルマスター）》粉丝向**非营利开源二创桌面宠物**，角色「藤田ことね」及相关知识产权归 **Bandai Namco Entertainment Inc. / QualiArts** 所有，禁止用于任何商业用途。
- 交互与独立运行架构致敬 `dsh-pet`，本地原声合成支持 `Irodori-TTS`。

<div align="center">
  <br />
  <img src="src/renderer/assets/gakumas/fktn-sign.webp" alt="Fujita Kotone Signature" width="180" />
  <br />
  <sub>「褒められるのが好き！ 褒めてくれる人が好きっ！ ファンのみんなが、だぁ～い好きっ♪」</sub>
</div>
