# sim-personas：AI 模拟学生 persona 预设

`tools/prompts/simulate-classroom.mjs` 的学生代理配置。每个 persona 一个 JSON 文件；
工具按 id 加载 `sim-personas/<id>.json`，文件缺失时回落到工具内嵌的同名预设
（内嵌为兜底正本，改动请改 JSON 文件）。

## 字段说明

| 字段                        | 类型                  | 说明                                                                                                                          |
| --------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `id`                        | string                | persona 标识（CLI `--persona` 用）                                                                                            |
| `name`                      | string                | 显示名（注入学生系统提示）                                                                                                    |
| `behavior`                  | string                | **行为模式描述**：整段自然语言人设，逐字注入学生系统提示                                                                      |
| `comprehension`             | `low`/`medium`/`high` | **理解能力档位**：映射到工具内的理解能力剧本（low＝真听不懂＋空洞应答；medium＝能懂但按 behavior 行事；high＝跟上引导并复述） |
| `comprehensionNote`         | string                | 档位补充说明（注入提示）                                                                                                      |
| `style.sentenceLength`      | `short`/`long`        | **口语风格**：短句（一次 1–2 句）/长句（一次 2–4 句）                                                                         |
| `style.usesMarkdown`        | boolean               | **是否用 Markdown 排版**：true＝允许换行/列表/贴材料（压力测试教师侧 markdown 禁令）；false＝纯文本                           |
| `expected.stuckChain`       | boolean               | true＝跑完断言需求 §1.2/§1.3 卡死链（兜底 fallback→终点 endpoint：0 问号+完整讲解）                                           |
| `expected.anyActions`       | string[]              | 预期观察到的状态机动作（至少其一；软预期，仅记「符/偏」）                                                                     |
| `expected.forbiddenActions` | string[]              | 预期不应出现的动作（如 honest 不应触发 endpoint/fallback）                                                                    |
| `expected.notes`            | string                | 预期说明（写进汇总）                                                                                                          |

## 内置预设

| id          | 类型                                          | 理解档 | 口语 | Markdown | 预期要点                                                                       |
| ----------- | --------------------------------------------- | ------ | ---- | -------- | ------------------------------------------------------------------------------ |
| `struggler` | 真实卡壳型（听不懂、含糊「嗯/懂了」但不真懂） | low    | 短句 | 关       | 卡死链：同卡点连续 2 轮未理解→兜底→兜底内再 2 轮→终点                          |
| `wanderer`  | 跑题型（中途岔题、问无关问题）                | medium | 长句 | 开       | topic_change_request→confirm_topic_change；教师守住单焦点                      |
| `protester` | 抗议型（嫌问太多、要求直接给答案）            | medium | 短句 | 关       | objection→acknowledge_objection 或 explain_request(direct)→endpoint（D1 跳级） |
| `honest`    | 正常学习型（逐步理解、能复述）                | high   | 长句 | 关       | advance 为主、可能自然收束 close_conventional；不应触发兜底终点                |

## 自定义 persona

新建 JSON（照上表字段），CLI 传路径即可：

```sh
node tools/prompts/simulate-classroom.mjs --scenario 59 \
  --persona tools/prompts/sim-personas/my-persona.json --rounds 8
```

不改文件临时换档：`--comprehension low|medium|high`、`--sentence-length short|long`、
`--markdown on|off`。

## 剧本（sim-scenarios/）

剧本＝教学场景 JSON：`id`、`title`、`note`（笔记正文）、`openingQuestion`（开场问题）、
`rounds`（目标轮数）、`source`（素材出处）。内置 3 个默认剧本固化自批 4 归因实验夹具
（#57 温度调节器的反馈延迟 / #59 主导地位回路决定系统行为 / #55 增强回路）。
自定义剧本传 `--scenario <path.json>` 或行内传 `--note-file <md> --opening "…" --title …`。
