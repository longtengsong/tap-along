# 10 秒产品演示 GIF · 产出说明

> 产出：`docs/launch/gif/tap-along-demo.gif`（README 首屏 / 社媒用）
> 来源：真实运行的应用（Electron 生产构建 + 演示模式），无任何补拍或伪造界面。
> 数据：全部为自造演示数据（出自 [gif-storyboard](../gif-storyboard.md) §4），录制用临时 userData，录制后即删除，未触碰真实数据。

## 1. 成片规格

| 项目 | 值                                                       |
| ---- | -------------------------------------------------------- |
| 文件 | `tap-along-demo.gif`                                     |
| 尺寸 | 800×512（源 1440×890 等比缩放，宽 ≤800px）               |
| 时长 | 9.87s（≤10s）                                            |
| 帧数 | 148 帧（15fps）                                          |
| 体积 | 108 KB（目标 <8MB，余量巨大）                            |
| 色板 | palettegen `stats_mode=diff` 192 色                      |
| 抖动 | sierra2_4a（对比过 bayer:bayer_scale=3，文字边缘更干净） |
| 循环 | `NETSCAPE2.0` 无限循环                                   |
| 音频 | 无                                                       |

关键帧核对图（与本 GIF 同字节解码导出）：

- `keyframe-1-intro.png` — 开场：演示横幅 +「也许能接上」桥接卡 + 右侧「这次会话的念头」（分镜镜 5）
- `keyframe-2-reply-streaming.png` — 输入一句回应 → 落笔 → 伴读逐字回应中（镜 6–8）
- `keyframe-3-final.png` — 完整契约收尾：实质回应 + ≤1 追问，输入框回到「落笔」

## 2. 内容与分镜对齐

10 秒 GIF 按 storyboard §5 的建议取「核心段」循环。原分镜镜 5–6 的「顺着这条线问」按钮已在当前版本移除（旧念头改为自动作为背景带入回应，见 `src/main/prompts/teacher-context.ts`），因此 GIF 录的是当前真实界面的等价流程：

1. **0–2.2s** 伴读页完整状态：演示横幅「演示模式 · 未连接模型 · 以下回应均为固定示例」、念头卡《深度工作》、「也许能接上」桥接卡（两条旧念头）、开场追问、右侧栏「这次会话的念头」
2. **2.2–4.4s** 在「写下你的想法……」逐字输入一句回应（自造演示数据）
3. **4.4–4.9s** 点「落笔」，用户气泡出现
4. **4.9–7.2s** 伴读逐字流式回应（演示模式固定话术三段契约：实质回应 → ≤1 追问，全程锚定当前念头）
5. **7.2–9.9s** 完整回应停留，形成循环首尾

## 3. 录制与组装方法（可复现）

环境：macOS (Apple 芯片) · Node 24 · 仓库依赖（electron 45 / playwright 1.64 / vite 8）。本机系统无 ffmpeg，使用 [ffmpeg-static](https://github.com/eugeneware/ffmpeg-static) b6.0 darwin-arm64 静态二进制（curl 下载至 `/tmp/gif-tapalong/ffmpeg-full`，下载后系统不落任何全局文件）。

```bash
# 0) 工具（如已重建过则跳过）
curl -sL -o /tmp/gif-tapalong/ffmpeg.gz \
  "https://github.com/eugeneware/ffmpeg-static/releases/download/b6.0/ffmpeg-darwin-arm64.gz"
gunzip /tmp/gif-tapalong/ffmpeg.gz && chmod 755 /tmp/gif-tapalong/ffmpeg-full

# 1) 构建当前源码的 main + renderer 产物（不改任何源码）
npm run package
#   注：本机 @electron/get 下载 Electron zip 失败也能用——forge 的 vite 步骤
#   已先产出 .vite/build/main.cjs 与 .vite/renderer/main_window/，
#   直接用仓库内 electron 二进制加载仓库目录即可（下述 Playwright 即如此）。

# 2) 录制：/tmp/gif-tapalong/record.mjs（Playwright _electron）
node /tmp/gif-tapalong/record.mjs
#   · mkdtemp 建临时 userData；TAP_ALONG_E2E=1 + TAP_ALONG_E2E_USER_DATA 隔离，不碰真实数据
#   · SQLite 直插自造演示数据：两条旧念头（日记/课程）+ 当前念头（出处《深度工作》）
#     + guidance（也许能接上）+ 开场追问 —— 同 gif-storyboard §4
#   · localStorage.setItem('tap-along:demo-mode','1') 进入演示模式（横幅全程可见）
#   · BrowserWindow.setContentSize(1440, 900)（系统 workArea 实际给 1440×890）
#   · CDP Page.startScreencast {format:'png', maxWidth:1440, maxHeight:890} 逐帧捕获
#   · 脚本化操作：停 2.2s → 逐字输入（150ms/字）→ 落笔 → 等「你主动分配」出现 → 停 3.6s
#   · 帧写入 /tmp/gif-tapalong/frames/，时间戳记入 manifest.json

# 3) 组装：/tmp/gif-tapalong/assemble.mjs（concat 时间轴 → 15fps → 两段法调色板）
node /tmp/gif-tapalong/assemble.mjs
```

assemble.mjs 核心等价命令（时间轴按墙钟归一化到 9.8s，裁掉页边纸色边距提高有效内容宽度）：

```bash
ffmpeg -y -f concat -safe 0 -i concat.txt \
  -vf "fps=15,crop=1354:866:86:24,scale=800:-2:flags=lanczos,\
split[s0][s1];[s0]palettegen=stats_mode=diff:max_colors=192[p];\
[s1][p]paletteuse=dither=sierra2_4a" \
  -loop 0 tap-along-demo.gif
```

## 4. 验收记录

- `ffmpeg -i tap-along-demo.gif -f null -` 全量解码：148 帧、9.87s，无报错（2026-12-17）
- GIF 头含 `NETSCAPE2.0` 循环扩展，浏览器/README 中无限循环播放
- 演示横幅在首帧/中间帧/末帧均可见；画面无 API Key、邮箱、真实笔记
- 录制用临时 userData（`/tmp` mkdtemp）在 finally 中递归删除
- 体积 108 KB ≪ 8MB 目标，未触发降帧率/降色板兜底

## 5. 后续可选

- 如需更小体积（如 X 附图 <15MB 无压力，当前已远低于所有平台限制），无需再压
- 55 秒主版视频仍按 `docs/launch/gif-storyboard.md` §2–3 制作（真机手动操作 + 真实模型），本 GIF 只承担 README 首屏循环演示
