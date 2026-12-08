# Orbit — 个人学习与工作台应用

一个桌面应用，为自学者设计的一体化学习管理平台。

## 功能

### 📚 笔记
- Markdown 实时预览编辑器，支持拖拽上传图片
- 工作区管理：组织不同学习项目的笔记
- 全文搜索与反向链接追踪

### 🎯 目标
- 多层次目标树：分组与目标混合，自由组织
- 目标关联目录：自动扫描工作区并关联笔记位置
- 标记系统：用三档灰阶标记（必考、难点、已挂过）
- 目录对账：检查目标与磁盘目录的一致性
- 拖拽调序：无限撤销，实时保存

### ⏱️ 倒数日
- 手填倒数日或绑定目标自动取日期
- 7 天内高亮、过期显示倒数
- 工作台集中显示最近到期的倒数日

### 🏠 工作台
- 问候与今日日期
- 四格快览：目标数、笔记数、待办（v3.0）、打卡（v3.1）
- 最近编辑的笔记
- 目标与倒数日速览
- 快速开始入口

## 技术栈

- **框架**：Electron + Vue 3
- **编辑器**：CodeMirror 6 + markdown-it
- **预览**：Mermaid 图表
- **数据**：JSON 文件存储（工作区 `meta/` 目录）
- **构建**：Vite + TypeScript

## 项目结构

```
orbit/
├── src/
│   ├── main/              # Electron 主进程
│   │   ├── index.ts       # 应用入口
│   │   ├── window.ts      # 窗口管理
│   │   ├── workspace.ts   # 工作区 IPC
│   │   ├── notes.ts       # 笔记 IPC
│   │   ├── goals.ts       # 目标 IPC
│   │   └── search.ts      # 搜索 IPC
│   ├── preload/           # Preload 脚本
│   │   ├── index.ts       # API 暴露
│   │   └── orbit.d.ts     # TypeScript 类型
│   ├── renderer/          # Vue 应用（渲染进程）
│   │   ├── src/
│   │   │   ├── App.vue    # 应用壳
│   │   │   ├── views/     # 页面（工作台、笔记、目标、倒数日）
│   │   │   ├── components/# 通用组件
│   │   │   ├── stores/    # Pinia 单例（笔记、目标）
│   │   │   └── styles/    # 全局样式
│   │   └── index.html
│   ├── core/              # 通用逻辑
│   │   ├── fs/            # 文件系统
│   │   ├── workspace/     # 工作区扫描、配置
│   │   └── meta/          # 目标、标记、倒数日数据层
│   └── shared/            # 类型定义
└── package.json
```

## 数据模型

### 工作区结构
```
WorkspaceRoot/
├── notes.md               # 笔记文件
├── folder/
│   └── notes.md
└── meta/                  # 工作区元数据
    ├── goals.json         # 目标树
    ├── labels.json        # 标记字典
    └── countdowns.json    # 倒数日列表
```

### 目标树（meta/goals.json）
```json
{
  "version": 1,
  "nodes": [
    {
      "id": "g1",
      "kind": "group",
      "name": "理工类",
      "parent": null
    },
    {
      "id": "c1",
      "kind": "goal",
      "name": "高等数学",
      "parent": "g1",
      "path": "courses/高等数学",
      "labels": ["exam-required", "hard"],
      "exam": "2027-04-11",
      "note": "重点在级数与微分方程。"
    }
  ]
}
```

### 标记（meta/labels.json）
```json
{
  "version": 1,
  "labels": [
    { "id": "exam-required", "name": "必考", "tone": "t1" },
    { "id": "hard", "name": "难点", "tone": "t2" },
    { "id": "failed", "name": "已挂过", "tone": "t3" }
  ]
}
```

### 倒数日（meta/countdowns.json）
```json
{
  "version": 1,
  "items": [
    {
      "id": "cd1",
      "title": "高等数学",
      "date": "2027-04-11",
      "goalId": "c1",
      "note": ""
    }
  ]
}
```

## 开发

### 安装依赖
```bash
npm install
```

### 开发模式
```bash
npm run dev
```

### 构建
```bash
npm run build
```

### 类型检查
```bash
npm run typecheck
```

## 版本

- **v1.0** — 初版：笔记编辑、工作区管理
- **v1.0.01** — 目标、倒数日、工作台；弹窗树形展示、排序
- **v2.0** — 脑图、任务列表（规划中）
- **v3.0** — 待办系统（规划中）
- **v3.1** — 番茄钟（规划中）

## 设计原则

- **极简**：没有请求的功能坚决不做
- **黑白**：整个应用只用黑白与灰阶，没有彩色
- **离线**：所有数据在本地 JSON，不依赖云服务
- **易读**：代码注释清晰，关键逻辑有中文说明

## 许可

MIT License

---

**开发者**：杨长老  
**仓库**：https://github.com/YXY-1106/orbit
