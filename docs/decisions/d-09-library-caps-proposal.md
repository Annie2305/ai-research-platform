# D-09：Library 上限提案

日期：2026-11-14。**已於 2026-11-14 獲 Product Owner 確認：採用本提案的數字、計數規則與 context 餘裕配套，四個數字可依需求調高。規格與 ADR 已記錄；實作與驗證已由 [票單 30](../../.scratch/mvp/issues/30-library-scopes-skills-prompts.md) 完成，票單 31–33 亦已完成（2026-11-14）。** D-07 已決定的單一 skill 32 KiB 不變。

## 建議值與草案比較

KiB 一律指 UTF-8 bytes / 1024，並非字數。以下是初始平台上限，不是建議每次填滿的目標。

| 上限 | 現行草案 | 建議 | 最大合理需求、餘裕與超限處理 |
|---|---:|---:|---|
| 每個 prompt（system/message） | 16 KiB | **8 KiB** | Process Window 最長請求範本估 6 KiB，留 2 KiB（33%）。拒絕過大的新版本，保留編輯內容；把資料與長篇方法放到檔案或 skill，不截斷文字。變數展開後的 message 仍需另做 context 檢查。 |
| 總渲染文字，system prompts 計入 | 96 KiB | **維持 96 KiB，system 必須計入** | 全領域 8 skills × 6 KiB＋2 system prompts × 4 KiB＋base/workbench/包裝約 4 KiB＝60 KiB，留 36 KiB（60%）。建議以最終完整 system 文字計數，包含 base、skills/文字資源、system prompts、workbench_prompt 與包裝，避免繞過總額；這項計數釐清已確認。超限拒絕 snapshot 儲存並列出各段用量，保留草稿。 |
| 每份 snapshot 啟用工具 | 32 | **維持 32** | 全領域去重上界估 26＝8 builtin＋5 preset＋13 script，留 6 個（23%）；單一流程約 10–16 個。超限回 `config_invalid`，請 owner 移除無關工具或改用較小任務配置，不自動停用技能必需工具。 |
| 每工作台的 workbench-scope Library Items | 200 | **100 個項目身分** | 將完整領域內容全部自行建立或 fork：8 skills＋32 prompts＋18 custom tools＋2 bundles＝60，留 40 個（67%）供團隊變體。額滿拒絕新增／fork，既有項目的新版本與舊 snapshot/run 讀取仍可用。 |

**設定方式：**四個數字都宜是有部署預設值、僅平台管理者可調的平台設定，集中由 API/worker 使用；不用改程式常數才能調升。`system` 必須計入總額、依 UTF-8 計量、不可截斷，以及不可變版本的保留是固定規則，不做可關閉選項。配額變更不得改寫既有 snapshot；調降需另定相容策略。

## 圖中的需求與估算

來源為外部設計資料夾 `~/Desktop/periodic-labs-archify-diagrams`：先讀 [README](../../../periodic-labs-archify-diagrams/README.md)、[PROJECT_SUMMARY](../../../periodic-labs-archify-diagrams/PROJECT_SUMMARY.md)，再讀各流程的 `candidate.json`、README 與 UML 原始檔。這些是設計圖，**尚無實際 prompt/tool schema 可量測**；以下是依步驟拆分的容量規劃，非實作清單或工程參數承諾。S＝system、M＝message；長度為每份範本，不含實驗資料。

| 使用案例與具體步驟 | prompts：數量與大小 | 同份 snapshot 的工具估算（builtin＋preset＋script） | 工作台自有項目估算：skill＋prompt＋preset＋script＋bundle |
|---|---|---|---|
| [Defect Diagnosis](../../../periodic-labs-archify-diagrams/defect-diagnosis/README.md)：#2–4 Understand Issue / Retrieve Data / Data Complete?；#5 Analyze Defect；#6 Compare Past Cases；#7–11 Rank / Write Report / Engineer approves? | 2 S × 2–4 KiB；4 M × 1–3 KiB：描述、補資料、下一步檢查、追加分析。S 放共用證據／報告規則，workflow 在 skill。 | **11＝5＋2＋4**。檔案四工具＋run_python；案例／規則搜尋 presets；缺陷指標、流況比對、製程異常與可選影像分析 scripts。沒有自動模擬工具。 | **15＝2＋6＋2＋4＋1** |
| [Process Window](../../../periodic-labs-archify-diagrams/process-window/README.md)：#2–5 Identify Parameters / Inputs Supported? / Plan Test Points / Preflight；#6–10 Simulation / Evaluate KPIs / Map Process Window / Coverage Enough? / Create Report | 2 S × 2–4 KiB；5 M × 1–6 KiB：研究請求、補資料、規劃／耦合、追加測試、報告審查。 | **16＝8＋3＋5**。三組模擬 presets；測試點、耦合／preflight、KPI、window/敏感度、圖表 scripts。多次迴圈重用同組工具。 | **18＝2＋7＋3＋5＋1** |
| [Cell_map Conversion](../../../periodic-labs-archify-diagrams/cell-map-conversion/README.md)：#1 Layout supplied?、#2 Already cell_map.csv?、Cell_map converter | 增量 0 S；1 M × 0.5–1 KiB。 | **1＝0＋0＋1**；已有 CSV 直接傳入。圖明示 converter 不讀寫 workspace；呼叫端既有工具另計，不替 converter 虛增檔案或模擬工具。 | **3＝1＋1＋0＋1＋0**，可與呼叫端共用 |
| [Recipe Generation](../../../periodic-labs-archify-diagrams/recipe-generation/candidate.json)：#2 conversion、#3 Retrieve & Assemble Context、#4/8 Generate batch、#5–7 preflight/sim/KPI、#9 Select best + report、#10 approval | 2 S × 2–4 KiB；4 M × 1–4 KiB：輸入、缺口、修訂、審查。 | **15＝8＋2＋5**：模擬 presets；轉換、候選生成、preflight、KPI、敏感度 scripts。 | **16＝2＋6＋2＋5＋1** |
| [Recipe Optimization](../../../periodic-labs-archify-diagrams/recipe-optimization/candidate.json)：#3 context、#4/8 Modify original recipe、#7 KPI vs original、Budget left?、#9 report | 2 S × 2–4 KiB；5 M × 1–4 KiB，另含基準比較。 | **15＝8＋2＋5**，重用 generation 工具，不為每輪建新工具。 | **17＝2＋7＋2＋5＋1** |
| [Run Simulation](../../../periodic-labs-archify-diagrams/run-simulation/candidate.json)：#2a inputs valid / #2b conversion、#3–6 prepare/submit/status、#7 KPIs + visuals、#9 optional next step | 1 S × 2–4 KiB；3 M × 1–3 KiB：輸入、更正重試、結果審查。 | **12＝8＋1＋3**：轉換、preflight、KPI/visual scripts。 | **11＝2＋4＋1＋3＋1** |
| [Run Analysis](../../../periodic-labs-archify-diagrams/run-analysis/candidate.json)：#2 Interpret question、#4 Match + compatible?、#5 Align & preprocess、#6 metrics、#7 Exp/Exp、Sim/Sim、Sim/Exp、#8 report | 2 S × 2–4 KiB；4 M × 1–4 KiB：問題、相容性澄清、比較、審查。 | **10＝5＋2＋3**：檔案四工具＋run_python；搜尋 presets；正規化、KPI、圖表 scripts；無自動啟動模擬。 | **13＝1＋6＋2＋3＋1** |
| [Recipe Recovery](../../../periodic-labs-archify-diagrams/recipe-recovery/candidate.json)：#2 Retrieve Run Data、#3 Rebuild Current State、#4 Enough Info?、#5–9 bounded recovery / Restart Supported?、#10 report | 2 S × 2–4 KiB；5 M × 1–4 KiB：中斷描述、狀態補充、限制、修訂、審查。 | **15＝8＋2＋5**：復原狀態、候選生成、preflight、KPI、敏感度 scripts；不支援 restart 時不模擬。 | **17＝2＋7＋2＋5＋1** |

[Platform Components](../../../periodic-labs-archify-diagrams/platform-components/README.md) 與 [platform.puml](../../../periodic-labs-archify-diagrams/uml-component-diagram/platform.puml) 指出 use cases 是 skills；Convert / Validate / Generate / Analyze 共用工具，不是每個節點一個 handler。上表是各流程獨立本地化的估算，**不能相加**：全領域共用兩個 system prompts、檔案工具、轉換、KPI、preflight、敏感度與圖表；約 24–32 prompts、8 skills、5 presets、13 scripts、2 bundles，即 **52–60 自有項目、26 啟用工具**。13 scripts 的盤點為 DD 四個＋PW 五個＋converter 一個＋其他流程的候選生成／復原狀態／資料正規化三個；只是容量拆分，實作可合併。

計數建議：每個 distinct Library Item 身分算一次，四種類型合計；fork 算新項目，平台項目引用不算本地項目，套用 bundle 複製引用不等於 fork。新版本不另占名額；withdrawn 項目仍算，避免以狀態切換繞過配額。工具按實際暴露的定義／名稱計數，preset 與 base 若都啟用就各算一個，dispatcher 不是額外暴露工具。原始資料、cell maps、模擬批次／測試點、報告、案例與 run manifests 都是 Workspace files，不占 Library 名額；其儲存配額與版本歷史容量需另行規劃。

## Context 的硬限制與缺口

2026-11-14 對本機 `arp` 資料庫做 `BEGIN READ ONLY` 查詢，只選模型名稱、狀態、`pi_model.contextWindow`／`maxTokens`：approved `scripted-dev`＝**200,000 / 8,192 tokens**；approved `gemma-4-26b-a4b-it`＝**262,144 / 8,192**；legacy scripted 已 revoked，不納入選擇。這是 ticket 13 的**本機登錄值，不是供應商規格驗證，也不代表公司 gateway 已確認**；實際輸出保留量取 snapshot 設定與模型上限的較小值。

用現有 admission 的 `ceil(UTF-8 bytes / 3)` 作**粗估而非保證**，以最大輸出 8,192 計：

| 情境 | 固定輸入粗估（包含工具定義） | 200,000 model 剩餘 | 262,144 model 剩餘 |
|---|---:|---:|---:|
| 規劃上界：system 60 KiB＋26 個工具各約 1 KiB | 29,355 tokens | 162,453 | 224,597 |
| 填滿上限的壓力情境：system 96 KiB＋32 個工具各約 2 KiB | 54,614 tokens | 137,194 | 199,338 |

「剩餘」已扣最大輸出，供**歷史對話、當次訊息、tool calls/results、檢索證據與協定額外負擔共同使用**，不是保證可聊幾輪。工具 schema 的 1/2 KiB 是情境假設，未量測且不是新上限；中文、JSON 與不同 tokenizer 的比例會變。未啟用的 message templates 不占固定 context；送出後的變數展開內容會占。Script 原始碼與 bundle manifest 不應整份當作工具描述送給模型。

**研究時發現的缺口（已由票單 30 處理）：不能只靠這四項 cap 保證放得下。** [ticket 12](../../.scratch/mvp/issues/12-context-fail-fast.md) 在票單 30 前的 admission 於 [chat.ts](../../apps/api/src/chat/chat.ts) 使用 `last_input_tokens + ceil(message_bytes/3) + max_output_tokens <= contextWindow`；當時新 session 的前項為 0，未另估完整初始 system/tools，配置變更也可能使舊量測失準。[ticket 13](../../.scratch/mvp/issues/13-agent-config-snapshots.md) 當時的 snapshot 驗證只加總 skills bytes，D-09/system prompts 尚未實作。因此 byte/count cap 都過關仍可能在第一輪 overflow。

**已確認、票單 30 已實作的配套要求：**在 snapshot 儲存及首次送出／切換配置時，計入完整 system 與模型實際會收到的工具描述/schema，要求 **固定輸入 tokens＋輸出保留量 ≤ contextWindow 的 50%**，至少留下另一半給對話與工具結果。優先用可用的模型 token 計數；若沒有，暫以 UTF-8 bytes 當 tokens 作保守估算並明示可能過度拒絕，仍非跨 provider 的精確保證。這可能使填滿 96 KiB 的配置在某些模型上被拒絕，是模型適配檢查，不是自動放寬 D-07。不能以 `/3` 壓力情境計算取代此驗證。

沿用 [ADR-019](initial-adrs.md#adr-019--fail-fast-context-window-policy)：admission 超限回 `409 context_exceeded`，不建立 run/entry；provider 回報超限則結束並修復該 turn。**不截斷、不壓縮、不自動換模型**；使用者縮小配置／證據範圍，或選擇可用的較大模型並開新聊天。單一長迴圈也會消耗 context，Library 上限不承諾任意輪數。

## 決策與後續驗證

1. **已確認：8 KiB / 96 KiB / 32 tools / 100 items**、完整 system 計數與 50% 對話空間配套；已記錄規格與 ADR，票單 30 已完成 API／runtime 實作。
2. **已確認：**以項目身分而非版本計數，withdrawn 仍占額度。新版本不受數量 cap 限制，版本歷史總儲存量需要另一個政策；不能為騰名額刪除仍被舊 snapshot 引用的版本。
3. 公司 gateway 的 approved 模型、實際 context／輸出上限及 token-count 方法尚未確認。請以一份最長的中英混合 Process Window 範本及實際 tool schemas 驗證 8 KiB／工具估值；若單份範本確實需要超過 8 KiB，再調升至草案 16 KiB。

依據：[ticket 07 Comments](../../.scratch/mvp/issues/07-decision-d07-skill-caps.md)、[spec Open decisions](../specs/ai-research-platform-spec.md#open-decisions-product-owner)、[ADR-023](initial-adrs.md#adr-023--library-scoped-skills-tools-and-prompts-and-domain-bundles)、[prompt renderer](../../packages/agent-runtime/src/prompt.ts)。外部設計連結指向同一台電腦的相鄰資料夾，其他 checkout 需另取得該來源。
