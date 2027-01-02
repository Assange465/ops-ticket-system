# 用到的别人的作品

本系统按 AGPL-3.0 发布。下面这些是别人的作品，按各自的许可使用。`npm run build` 会把打包进网页的开源代码的许可写到 `web/dist/licenses.md`，部署时跟网页放在一起。

## 改写过的代码和参考过的样子

这几个项目都是 MIT 许可，许可全文在下面。

| 项目 | 用在哪里 | 版权 |
|---|---|---|
| [shadcn/ui](https://github.com/shadcn-ui/ui) | `web/src/components/ui/` 里的按钮、标签、菜单、侧边栏和滑出面板，`web/src/styles.css` 里的几个状态写法。从它的代码改写，只留用得到的部分 | Copyright (c) 2023 shadcn |
| [DawnUI](https://github.com/csuyincs-creator/dawnui)（提交 00cdd11） | 卡片、分段切换、标签和“上门经过”的竖线，参考样子和部分尺寸，代码是自己写的 | Copyright (c) 2026 清晨方白晓 (Fang Baixiao in the morning) |
| [unslop-dashboard](https://github.com/yasirnoori/unslop-dashboard)（提交 dfdefd4） | 层次、分组、侧边栏和数字卡，参考方法和部分尺寸，代码是自己写的 | Copyright (c) 2026 Yasir Ahmad Noori |
| [emilkowalski/skills](https://github.com/emilkowalski/skills)（提交 f5ea3bc） | 按下去的反馈、菜单和小窗口的快慢。用了它的曲线 `cubic-bezier(0.23, 1, 0.32, 1)`，其余代码是自己写的 | Copyright (c) 2026 Emil Kowalski |

```text
MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 网页用到的安装包

版本以 `package-lock.json` 为准，许可全文在各个安装包里。Geist 字体的许可另外放在 `web/public/geist-license.txt`，和字体一起发布。

| 安装包 | 用途 | 许可 |
|---|---|---|
| tailwindcss、@tailwindcss/vite | 样式，只在打包时用 | MIT |
| tw-animate-css | 菜单和滑出面板的动画，只在打包时用 | MIT |
| radix-ui | 菜单、滑出面板的键盘操作和读屏支持 | MIT |
| class-variance-authority | 按钮、标签的几种样子 | Apache-2.0 |
| clsx、tailwind-merge | 拼接类名 | MIT |
| lucide-react | 图标。其中一部分来自 Feather | ISC，来自 Feather 的是 MIT |
| @fontsource/geist-sans | Geist 字体，只用拉丁字母和数字。中文用电脑和手机自带的字体 | OFL-1.1 |
