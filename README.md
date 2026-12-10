# ROS 2 Inspector

VS Code 的 ROS 2 运行时面板（Humble）。

## 功能

- **侧边栏**：活动栏 ROS 2 图标下的「ROS 图」视图，分「环境」「话题」「服务」「动作」「节点」五组。点击话题打开实时面板；
  节点可展开查看发布、订阅、服务（发布/订阅中的话题同样可点击查看）。节点、话题或服务的名称集合变化时自动刷新（0.5 秒检查一次），
  也可点标题栏刷新按钮。`_` 开头的隐藏节点不显示（与 `ros2 node list` 一致）。
- **环境（source 入口）**：侧边栏「环境」分组列出当前 source 的脚本（不存在的显示警告并跳过）。
  标题栏 ➕ 自动列出工作区下 `install*/setup.bash` 供选择，也可浏览任意文件；条目右侧 ✕ 移除。
  修改写入 `ros2Panel.setupScripts`（工作区已有该配置时写工作区，否则写用户设置），后端自动重启。
- **话题实时查看**：命令 `ROS 2: 查看话题` 选择话题，在面板中显示最新消息、实际频率和累计条数，可暂停。
  数组与字符串截断到 64 个元素，订阅 QoS 为 BEST_EFFORT + VOLATILE（兼容所有发布者，但收不到 latched 历史消息）。
- **话题发布**：侧边栏话题右侧 ▶，或命令 `ROS 2: 发布话题`（可选「新话题…」手动输入话题名和类型）。
  面板中编辑 JSON（预填该类型默认值），设置频率（0 为单发，>0 循环）与 QoS（RELIABLE/BEST_EFFORT、
  VOLATILE/TRANSIENT_LOCAL），点「发布」/「停止」。时间戳沿用 `ros2 topic pub` 关键字：`builtin_interfaces/Time` 字段写 `"now"`、
  `std_msgs/Header` 写 `"auto"`，每次发布（含循环每一拍）刷新为当前时间；模板中的 Time 字段默认预填 `"now"`，
  需要固定时间时改回 `{"sec": ..., "nanosec": ...}`。新建发布者的首次单发延迟 0.5 秒以等待订阅者发现；
  关闭面板或后端重启时停止发布。
- **服务**：侧边栏「服务」分组列出全部服务，点击打开调用面板（也可用命令 `ROS 2: 调用服务`）。
  面板中编辑请求 JSON（预填模板，同样支持 `now`/`auto`），设置超时（默认 5 秒），显示响应与耗时；
  服务不存在时提示「服务不可用」。内部服务（每个节点自带的参数服务 `rcl_interfaces/srv/*` 与动作底层的 `*/_action/*` 服务）默认隐藏，标题栏漏斗按钮切换。
  Humble 不支持服务调用监听，无法查看其他节点之间的调用内容。
- **动作**：侧边栏「动作」分组（节点下也有「动作」分类）或命令 `ROS 2: 动作（观察/发送目标）`。
  面板打开即被动订阅 `_action/status` 与 `_action/feedback`，可看到包括其他节点发出的目标状态与最新反馈；
  编辑目标 JSON 后「发送目标」，显示接受情况与结果，「取消目标」请求取消。每个动作同时只允许一个本面板目标；
  **关闭面板会取消本面板仍在执行的目标**（同 `ros2 action send_goal` 的 Ctrl+C）。其他节点目标的结果无法被动获取。
- **安全检查**：调用服务或发送目标前先确认服务端存在，不存在立即报错；目标请求超时会销毁客户端丢弃挂起请求，
  避免服务端上线后被意外执行。
- **状态栏**：显示 `ROS_DOMAIN_ID` 与节点数，点击切换 Domain（写入 `ros2Panel.domainId`）；后端退出时点击重启。

## 架构

```text
extension (TypeScript)  ──stdio JSON-lines──>  backend/ros_backend.py (rclpy 常驻节点)
```

扩展通过 `bash -c "source ... && exec python3 ros_backend.py"` 启动后端，后端继承 ROS 环境，
因此可直接解析工作区自定义消息。`extensionKind: workspace` 使 Remote-SSH 下后端运行在远端机器上。

## 配置

| 键 | 默认值 | 说明 |
|---|---|---|
| `ros2Panel.setupScripts` | `["/opt/ros/humble/setup.bash"]` | 依次 source，支持 `${workspaceFolder}`，不存在的文件跳过 |
| `ros2Panel.domainId` | `null` | 后端使用的 `ROS_DOMAIN_ID`；为空沿用环境变量。从桌面启动的 VS Code 不加载 `.bashrc`，建议显式设置 |
| `ros2Panel.python` | `python3` | 后端解释器 |

例如 colcon 工作区：

```json
"ros2Panel.setupScripts": [
  "/opt/ros/humble/setup.bash",
  "${workspaceFolder}/install/setup.bash"
]
```

## 开发

```bash
npm install
npm run compile
# VS Code 打开本目录按 F5 启动扩展开发宿主
npm run package   # 打包 vsix，code --install-extension xxx.vsix 安装
```

后端可单独调试：

```bash
source /opt/ros/humble/setup.bash
echo '{"id":1,"op":"list_topics"}' | python3 backend/ros_backend.py
```
