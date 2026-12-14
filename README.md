# 自言之地

用于发布生活随笔和技术笔记的静态网站。首页展示最近文章，归档按年份组织。页面自动适配手机和桌面，并支持切换浅色和深色模式。

## 写一篇文章

在 `content/` 下新增 Markdown 文件，例如 `a-walk.md`。文件名用小写英文字母、数字和连字符，这也是文章网址的一部分。文件内容如下：

```markdown
---
title: 一次散步
date: 2026-12-04
category: life
summary: 一句话说明这篇文章写了什么。
---

从这里开始写正文。
```

`category` 填 `life` 或 `tech`。需要暂时隐藏文章时，可以在文章信息里加 `draft: true`。如果仓库是公开的，推送后的 Markdown 源码也能被访问；私人草稿应留在本地。两篇初始文章用 `sample: true` 标为示例，替换后可以删除示例文件。

站点名称、简介和关于页内容在 `site.json` 中。首页首屏使用站主提供的[球场全景照片](assets/stadium-panorama.jpg)，原图带有 ECHOFOOTBALL 水印；第二张轮播卡是一座用 Three.js 搭建的 3D 悬浮天空球场，球场、四座看台、观众和球员都在云端小岛上，场景的日间/夜间灯光跟随网页主题切换。Three.js（MIT）已随站点放在 `assets/three.module.min.js`，不依赖外部 CDN。

## 预览和发布

需要 Node.js 20+ 和 npm。在项目目录运行：

```sh
npm ci
npm run build
npm run preview
```

在浏览器打开 `http://127.0.0.1:4173/`。完成修改后，运行 `npm run build`，提交正文和生成后的 `docs/`，再推送到 `main`。在 GitHub 仓库的 **Settings → Pages** 选择 **Deploy from a branch**，分支选 `main`，目录选 `/docs`。启用后，每次推送都会触发发布。
