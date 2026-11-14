# 07: Decision D-07: skill size caps and text-only resources

**What to build:** The Product Owner confirms or changes the proposed skill caps (32 KiB per skill, 96 KiB total rendered) and the text-only supporting resources rule (ADR-021). The outcome is recorded in the spec's open decisions.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] Decision recorded in the spec's open-decisions table (D-07) with date
- [x] If the caps change, ADR-021's consequences are noted accordingly
- [x] Decision D-09 (Library caps, ADR-023) recorded with date: 8 KiB per prompt, 96 KiB complete rendered system text, at most 32 tools per snapshot, at most 100 workbench-scope item identities; adjustable platform defaults and model-context headroom policy

## Comments

- 2026-11-14: The Product Owner confirmed the proposed D-07 caps unchanged (32 KiB per skill, 96 KiB total rendered, text-only resources), in the overnight orchestration session. Recorded in the spec's open-decisions table. ADR-021 needs no change. **D-09 (Library caps) was not explicitly confirmed** and stays open; it is needed by ticket 30, not by ticket 13. Ticket 13 is unblocked by this decision.

- 2026-11-14 (Product Owner): **D-09 is not decided yet.** Base the numbers on the platform's use cases. A research subagent should read `~/Desktop/periodic-labs-archify-diagrams` (use cases and activity diagrams for this platform: for example `defect-diagnosis`, `process-window`, `cell-map-conversion`, `platform-components`), estimate what users need from the Library (how many prompts, tools and workbench-scope items, and how large), and propose D-09 numbers with reasons. The Product Owner then confirms. Current proposal: 16 KiB per prompt; `system` prompts count toward the 96 KiB total; at most 32 tools per snapshot; at most 200 workbench-scope items per workbench.

- 2026-11-14（D-09 研究提案，待 Product Owner 確認）：已依使用案例圖與目前模型目錄整理 [Library 上限提案](../../../docs/decisions/d-09-library-caps-proposal.md)。建議每 prompt 8 KiB、總 rendered 96 KiB（system 計入）、每 snapshot 32 tools、每 workbench 100 個自有項目身分；另列完整 system 計數、context 餘裕與版本計數問題。僅研究文件，未修改 spec／ADR／程式，D-09 checkbox 保持未勾選，未啟動票單 30–33。

- 2026-11-14（Product Owner 正式確認）：「好 就這樣 請繼續」。採用 [D-09 提案](../../../docs/decisions/d-09-library-caps-proposal.md) 的數字、完整 system 計數、項目身分／withdrawn 計數及 50% context 餘裕配套；四個數字作為可調平台預設，之後可依需求調高。已記錄 spec Open decisions、AR-3/AR-5 與 ADR-023，D-09 關閉。此提交只記錄決策，未實作上限檢查，未啟動票單 30–33。驗證：文件連結、決策一致性、git diff --check。
