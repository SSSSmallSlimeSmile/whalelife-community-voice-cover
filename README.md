# 嗓子 · GSV 翻唱（voice-gsv/hub）

WhaleLife 的翻唱子插件，挂在「嗓子 · GSV」（`voice-gsv`）下面。

- 它自己不带引擎：音色、参考音、语速、引擎端口全部读嗓子的配置，换声与念白走嗓子的 `voice.tone` 服务。
- **必须先装嗓子，再装本插件**；嗓子没装或版本太低时用不了。

## 装在哪

| 项 | 值 |
| --- | --- |
| 仓库 | https://github.com/SSSSmallSlimeSmile/whalelife-community-voice-cover |
| 完整运行 ID | `voice-gsv/hub` |
| 直接父插件 | `voice-gsv`（嗓子 · GSV），最低实测 **0.8.11** |
| 安装位置 | `plugins/voice-gsv/sub/hub/`（商店安装会自动放到这里） |
| 需要的公开接口 | 嗓子仓库的 [`公开接口约定-翻唱.md`](https://github.com/SSSSmallSlimeSmile/whalelife-plugin-voice-gsv/blob/main/公开接口约定-翻唱.md) |

安装顺序：

1. 在商店安装 / 更新「嗓子 · GSV」到 0.8.11 或更新；
2. 再安装本插件（子插件 `voice-gsv/hub`）；
3. 在控制台插件管理里应该看到「嗓子 · GSV」下缩进的「嗓子 · GSV 翻唱」。

手动安装：把本仓库放到 `plugins/voice-gsv/sub/hub/`（保持 `plugin.yaml` 和 `index.ts` 在目录根部）。

## 功能

- **翻唱页**
  - 选歌：从曲库（翻唱页「曲库」页签录入的本地歌曲文件夹）里搜，找不到时可选上网找歌（B 站 / 音乐台）并下载进曲库
  - 音色：可选嗓子里的任意音色，**含情绪**（如 `furina@慵懒`、`sandrone@生气`），也可选没设过的 `furina@情绪` 现造
  - 唱哪一段：手动起点/时长、**只唱高潮**（自动找副歌，`chorus`）或整首
  - 混音与换声：人声微调 dB（0 = 沿用原曲人声/伴奏平衡）、人声空间感（混响 0~1）、成品响度归一 LUFS、换声前去混响、干声预处理（去和声→去混响→降噪）、和声保留、低精度换声（fp16）、音色引导强度 CFG、扩散步数、自动微调音高、自动对齐
  - 混音融合：换声干声先做暖化 EQ（220Hz 低架补中低频体、压 1kHz 硬感 / 2.8kHz 刺 / 6kHz 高频）+ 短混响（默认 1.3 秒、湿声约 -12 dB，左右去相关），再按原曲里人声相对伴奏的 LUFS 差摆人声（原曲人声特别小/大时夹在 -6~+4 LU），最后叠回伴奏压限；干声贴耳发干、飘在伴奏上面时就是这套在修
  - 干声复用与只重混音：只改混音参数时直接重混（0.x 秒），不重跑分离/换声
  - 批量队列、最近任务（含失败原因、单条/全部重试）、进度（阶段 + 百分比）、中止、插件重载/崩溃后的中断标记
  - 自动清理：成品目录与干声缓存的上限可在「曲库」页签设置
- **翻唱回执**：调用 `cover_song` 真正开始唱之前，插件替模型在当前渠道先回一句「收到，翻唱《歌名》。」（QQ 群走 `qq.sendGroupText`、QQ 私聊走 `qq.sendText` 的 acknowledgement 通道，通过可选的 `qq` 服务 `ctx.get("qq", false)` 发送；网页等其它渠道不回；发不出去只记日志，不挡翻唱）
- **翻唱使用设定自动载入（`guide.ts`）**：把翻唱必须动工具、只保留工具返回的 `[[voice:...]]`、唱完怎么回、翻唱前先回「收到」、回复里不许抄【本条用户发言人】/【历史来源】这类系统标签行等约定，附在 `cover_list_songs` / `cover_voices` / `cover_song` / `song_download` 的工具结果末尾，并用 `ctx.sessions.appendContext` 写进当前会话背景；换模型、换人格用翻唱也自动带着这些约定
- **唱完唤醒嗓子引擎**：翻唱收尾（成功/失败/取消）时如果嗓子引擎离线（闲置自动停过，或翻唱前为给 Seed-VC 让显存被停掉），后台调用 `voice.tone.ensureEngine` 把它拉起来（父插件没提供入口时按嗓子配置直接 spawn）；批量队列还有下一首时先不唤醒，等最后一首唱完再唤醒；不阻塞成品返回，唤醒失败只记日志
- **曲库页签**：录入本地歌曲文件夹（可探测常见 QQ 音乐 / 网易云音乐 / 本地音乐目录）、搜索曲库、上网找歌设置、自动清理设置
- **运行设备页签**：GPU 运行 / CPU 运行切换（改写嗓子的启动参数并重启引擎）
  - 设备选择会先保存。自动停止只接受配置了绝对路径的 `gsv_server` 或 `gsv_server.exe`，并核对本插件的 `data/device_state.json` 或嗓子的 `data/started.json`（只读）。升级后旧状态不能单独证明归属。无法确认时会保留进程，请先核实所属实例，再从对应的嗓子页停止引擎并重试。
- **试听与合成参数**：选音色试听、试听参考音、调合成参数

### 已移除

- 中文翻唱（按中文歌词逐字念白再对齐旋律）这条路在 0.3.9 起整套删除：念白式合成不像唱歌。
  现在的中文翻唱只走普通翻唱（换音色），即原唱唱什么就换什么，不重写歌词。

## 本机需要准备的东西

这些都在插件外，配置在本插件的 `data/config.json` 里（或页面里改），**不随仓库分发**：

| 用途 | 依赖 | 说明 |
| --- | --- | --- |
| 翻唱核心 | demucs（人声分离）、Seed-VC（换音色）、ffmpeg、Python | 路径见 `cover.python_path`、`cover.seed_vc_root`、`cover.ffmpeg` |
| 有没有人声歌词 | faster-whisper（默认 `large-v3-turbo`） | `cover.whisper_root`、`cover.asr_python`（`site-packages` 没填会自动找 AstrBot 默认目录）；首次检测后会缓存；检出没歌词会跳过并继续找有歌词的版本 |
| 和声保留 / 干声预处理 | `audio_separator`（`uv pip install audio-separator onnxruntime`） | 没装时翻唱页对应勾选禁用 |
| 高潮检测 | librosa（Seed-VC 那个 Python 环境里有） | `scripts/chorus.py` |
| 上网找歌 | yt-dlp（`cover.ytdlp_python`） | 可选，`cover.auto_download` |

`scripts/` 里四个 Python 脚本由插件用子进程调用，路径都在 `data/config.json` 的 `cover` 中配置；换机器时把路径改到本机即可。

## 数据在哪

- 本插件配置与数据：`plugins/voice-gsv/sub/hub/data/`（`config.json`、`cover/` 下的 `out`、`cache/dub`、`job.json`、`job-history.json` 等）
- 嗓子的配置：`plugins/voice-gsv/data/config.json`（只读；`gsv.args` 由「运行设备」写回）

## 兼容约定

本子插件依赖嗓子的公开接口（`voice.tone` 服务 `apiVersion 1.0.0`、嗓子 `data/config.json` 的若干字段、引擎 HTTP 端点、浏览器共享键）。
接口的完整说明、变更规则与冒烟清单位于嗓子仓库的 [`公开接口约定-翻唱.md`](https://github.com/SSSSmallSlimeSmile/whalelife-plugin-voice-gsv/blob/main/公开接口约定-翻唱.md)。

- 1.x 版本内只增不改、不改名；删除或改语义时升主版本，并至少留两个次版本。
- 嗓子改变或移除这些接口时，会在发布前复测本子插件并相应调整兼容记录。

## 许可

本仓库以 MIT 许可发布，见 [LICENSE](LICENSE)。

## 版本

见 [CHANGELOG.md](CHANGELOG.md)。当前版本 0.3.10。
