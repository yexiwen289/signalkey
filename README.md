# SIGNALKEY — 无轨键盘音游

任意键即命中的音游：DDC 模型从音频提取起音 → 生成谱面 → 按任意键卡点。无轨道、无键位限制、随机位置。**DDC 模型与权重已内置，开箱即用。**

## 开箱运行

### 网页版
```bash
pip install -r requirements.txt        # numpy / scipy / torch
python server/server.py                 # http://127.0.0.1:8765
```
浏览器打开 `http://127.0.0.1:8765/`，拖入音频即可。

### 桌面版（Windows exe）
```bash
npm install
npm run pack                            # 产物 dist/SIGNALKEY-win32-x64/SIGNALKEY.exe
```
双击 `SIGNALKEY.exe`。需本机 Python 含 torch/numpy（自动探测 `PULSE_PYTHON` 环境变量 → Electron 内置 → RPE runtime → PATH）。

音频校验（`ffprobe`）需 PATH 中有 `ffmpeg`/`ffprobe`。

## 核心玩法

- **任意键命中**：只判时机，不判键位；多指同按各自消费一个音符
- **只有 Tap 一种音符**：收缩环到点按一下即 Perfect
- **多押**：高置信度重音生成多押组（最多 5 个音符），到点只需**任意两个不同键同按**即整组全 Perfect；组内有连线表达整体
- **防糊模式**：预告期（收缩环合拢前）按键 → 该音符记糊、变灰、到点命中只给 85% 分；完全空按不记糊
- **Perfect 反馈**：命中处金色爆开，无中间大字；Miss 全屏红闪
- **判定**：窗口内 Perfect，窗口外 Miss（无 Good 档）
- **满分 1,000,000**：每音符等权；评级按 Phigros 分数阈值（φ / V / S / A / B / C / F）
- **判定偏移自动校准**：开局滚动采集按键偏差中位数，无需手动调；AUTO PLAY 自动全 Perfect 用于验收

## 数字难度（1~20，支持小数）

数字难度**真实改变谱面**，不只是改标签：

| 参数 | 难度 1 | 难度 20 |
|---|---|---|
| 音符置信度门槛 | 0.85 | 0.30 |
| 最小峰间隔 | 0.22s | 0.03s |
| 最大多押 | 2 键 | 5 键 |
| 判定窗口 | ±130ms | ±55ms |
| 弱峰兜底 | 关 | 子峰切分/插值 |

预设「宽松/标准/严格」= 数字 4/10/16 的快捷档。载入后显示实际统计（notes / notes·s⁻¹ / 最大多押 / 判定窗 / 一致性校验）。

## 音符编排编辑器

载入谱面后点「编辑编排 / ARRANGE」进入：
- 拖拽音符改位置，拖拽多押中心整组平移
- 双击空白新增音符，右键删除音符（多押删整组）
- 时间滑块 / 滚轮浏览全曲
- 保存后按难度持久化到谱面缓存；重置恢复自动编排

## 持久化

- 谱面按音频指纹缓存：`data/charts/<hash>.json`（原始 peaks + 分类谱面 + 自定义编排）
- 原音频缓存：`data/audio/<hash>.bin`；网易云下载：`data/downloads/`
- 成绩：`data/scores/<hash>.json`（每谱面保留最近 100 次）；封面：`data/covers/`
- 玩家底力（0~18）：所有谱面最佳分前 12 名平均；菜单与结算页显示
- 桌面版数据目录：`%APPDATA%/pulseforge-data`（避免安装目录只读）

## 网易云直连（可选模块）

菜单「NETEASE / 网易云直连」搜索曲名/歌手 → 选曲 → 从公开社区接口下载音频 → **只保存到用户本机** → `ffprobe` 校验（拒绝 <30s 试听片段、<128kbps 低码率、损坏文件）→ 自动送入 DDC 生成谱面并开局。下载时一并保存封面作游戏背景。

### 版权边界（重要）

- 本模块**不内置、不随仓库分发任何音频文件或派生谱面**；音频仅保存在用户本地，绝不上传或分发。
- 接口仅用于访问公开可用的音乐信息；下载与使用的合法性由用户自行判断。
- **仅限用户下载自己有权获取的内容，用于个人本地娱乐。** 请勿用于任何商业用途或二次分发。
- 若相关服务条款或当地法律不允许，请停止使用该模块；核心玩法（本地文件拖入）完全不受影响。

## 目录

```
server/
  analyzer.py      DDC 起音提取（调用内置 ddc_onset）
  ddc_onset/       内置 DDC 模型 + 权重（weights/*.bin，开箱即用）
  server.py        HTTP 服务 + 本地 JSON 持久化
  netease.mjs      可选网易云下载脚本
web/               index.html  style.css  app.js
data/              charts/ scores/ audio/ covers/ downloads/（运行时生成）
main.js            Electron 桌面壳
requirements.txt   Python 依赖
```

## 技术管线

ffmpeg 解码 → DDC（内置模型）提取起音 → RMS 能量包络估音长 → `peaks[]`（seconds/strength/confidence/band）→ 前端按难度分类 → Canvas 渲染 → Web Audio 时间轴同步 → 结算与轨迹 JSON 导出。
