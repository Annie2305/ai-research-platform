# 27: run_python analysis workflow end to end

**What to build:** The agent reads an authorised CSV, writes Python analysis code, runs it with `run_python` in the CPU sandbox, and the CSV, PNG and Markdown outputs become versioned, previewable files with lineage to the code, environment, job, inputs and run (ADR-015, AC-15).

**Blocked by:** 18 Lineage for files and agent runs, 26 Sandbox Manager and CPU sandbox security

**Status:** ready-for-agent

- [ ] `run_python` waits for completion from the agent's view while executing as an asynchronous job; tool timeout exceeds job timeout
- [ ] Outputs and the log are committed in one transaction to the output folder and appear on the event stream
- [ ] The CSV renders as a grid, the PNG via the content origin, and the Markdown sanitised (E2E)
- [ ] Lineage from an output returns the Python execution (code hash equal to the transcript's tool-call code, image digest, Python version, package manifest hash, job), inputs with hashes, tool execution, agent run and snapshot
- [ ] Authorised users can read the code text from the execution record
