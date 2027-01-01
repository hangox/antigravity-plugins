# 反重力 LCU 预览联动规则

当在 Antigravity 中执行 LCU（`lcu.js` / `lcu.js_reset`）桌面或浏览器自动化操作时：

- **默认保持安静**：不要在每次操作时强制弹出右侧面板；
- **安静提供可点击直达入口**：在回复末尾附带一次 `[反重力 LCU 预览](sidecar://lcu-preview/lcu_ui/)`，用户点击即可在右侧辅助面板实时观看目标窗口画面、动作时间线并一键停止控制；
- **按需呼出**：仅当用户明确要求“打开 LCU 预览面板 / 在右边看 LCU 操作”时，调用 `lcu-preview_lcu_ui` 的 `preview_lcu` 工具。
