# ktn_nuinui_vpet — 《学园偶像大师》藤田ことね桌面宠物（对齐 `dsh-pet` 全功能版）

面向 Windows 独立运行的 Electron 桌面宠物，功能与动画架构全面对齐 `dsh-pet` 独立版，角色为《学园偶像大师》**藤田ことね（经典私服 `casl-0000`）**。

## 核心特性（对齐 `dsh-pet` 全家桶）

- **2D 日系 Q 版画风 + Skin Pack 热换装**：
  - 默认皮肤 `casual`（对齐 `gemini-chan` / `dsh-pet` 2D 二次元 Q 版画风，12 套透明归一化姿态，精准还原淡蓝发顶光圈、珍珠发夹、薄荷/浅紫/奶油白复古防风外套、`Spring` 鹅黄卫衣、紫格纹裙与姜黄运动鞋）。
  - 附赠可选皮肤 `plush`（实物绒毛ちびぐるみ风，12 套透明姿态），右键「切换服装」一键热换。
  - **双轨无缝升级**：`skins/casual/assets/` 中放入任意同名透明 VP9 `.webm`（或额外新 `.webm` 动作）即自动优先播放并加入动作分类菜单。
- **物理与多宠交互**：直接抓身子过阻尼弹簧拖拽（可切刚性）、速度倾角、甩抛重力反弹与 Q 弹压缩、**双击按住弹弓发射**、**多宠同屏与宠物互撞动量弹开**、悬浮名字提示、固定原地模式 (`fixedEnabled`)。
- **权重动画链与睡觉三段**：完全对齐 `dsh-pet` 的 `idle / turn / move / categories` 权重调度、`noMirror` 防镜像、三段式睡觉（入睡 → 循环说梦话 → 醒来，睡着防打扰）。
- **ことね专属桌宠玩具**：**🪙 闪亮金币诱饵**（追着金币跑两眼冒星）与 **✨ 应援荧光棒**（挥动荧光棒偶像营业）。
- **AI 碎碎念与独立聊天窗**：兼容 OpenAI / DeepSeek / Gemini / 本地 Ollama；支持人设定制、定时碎碎念、独立聊天窗（`Ctrl+V` 贴图 / 选图、记忆轮数分隔线、表情包配图 `[MEME]`、对话联动表演动作 `[ACTION]`）。
- **语音播报（Edge-TTS + Windows 离线 SAPI 自动回退）**：SHA-256 本地音频缓存，**气泡等待语音播完再收起**，支持聊天窗单句重播。
- **待办 / 天气 / 余额 / 通知 / 设置页**：
  - 头顶随宠移动的 **待办清单面板**（日期+时间选择、7d→5m 阶梯到期提醒、二次确认删除）。
  - 免 Key **天气与 IP 定位**（Open-Meteo，自动注入 AI 对话环境背景）。
  - **6 档余额展示**（DeepSeek 官方 / 自定义接口，按额度演「钱袋满溢 → 分文不剩」）。
  - **6 档工作状态联动 + 失焦系统通知**。
  - 完整独立 **可视化设置窗口**。

## 快速开始

```powershell
# 1. 安装依赖（国内网络建议指定 Electron 镜像）
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
npm install
node node_modules/electron/install.js

# 2. 启动桌宠
npm start

# 3. 运行全套单元测试
npm test
```

## 快捷键与操作

- **左键单击**：摸头互动（连点 4 次触发鼓腮吐槽）
- **左键按住拖拽**：直接抓取身体拖拽拎起，快速甩手抛掷反弹
- **左键双击按住拖拽**：**弹弓拉弓蓄力发射**（松手起飞）
- **鼠标悬停宠物时按键**：`T` 打开聊天窗｜`D` 开关头顶待办面板｜`S` 切换睡觉/唤醒
- **`Ctrl + Shift + K`**：全局快速显示 / 隐藏桌宠
- **右键宠物 / 系统托盘**：聊天、碎碎念、待办、天气、余额、睡觉、玩具、分级动作点播、换装、打开设置窗

## 10 秒透明 WebM 视频提示词与自动化管线

- 10 秒动作提示词配方：[prompts/kotone-10s-video-prompts.md](prompts/kotone-10s-video-prompts.md)
- 睡觉三段接力配方：[prompts/kotone-sleep-video-prompts.md](prompts/kotone-sleep-video-prompts.md)
- 静态图集提示词配方：[prompts/chibigurumi-kotone-nb3.md](prompts/chibigurumi-kotone-nb3.md)

将图生视频模型（豆包 / 可灵 / Veo 等）生成的纯品红/绿幕 `.mp4` 放入 `video_dsh_v2/` 目录后，一键转码为透明 VP9-Alpha `.webm`（自动保护ことね薄荷绿外套、按首尾站立帧中位数对齐地面线）：

```powershell
npm run assets:video -- --input video_dsh_v2 --output skins/casual/assets --preview-dir raw/previews
```

## 本地 HTTP & Hook 接口 (`http://127.0.0.1:17340`)

对齐 `dsh-pet` 独立版 HTTP 契约：
- `GET /api/health`、`GET /api/state?since=<counter>&timeout=<ms>`（长轮询）
- `POST /api/lock?pet=`、`POST /api/lock/release?pet=`（第三方占用锁）
- `POST /api/anim?pet=`、`POST /api/position?pet=`、`POST /api/throw?pet=`、`POST /api/sleep?pet=`、`POST /api/wake?pet=`
- `POST /api/say` / `/api/broadcast`、`POST /api/whisper`、`GET/POST/DELETE /api/chat`
- `GET/POST/PATCH/DELETE /api/todos`、`POST /api/environment`、`POST /api/balance`
- `POST/DELETE /api/work-status`、`POST /api/hook`（Agent / Antigravity 生命周期事件）
- `GET /api/voice/voices`、`POST /api/voice/speak`、`GET/PUT /api/config`
