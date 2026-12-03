# RTLens

一个用于阅读 **Verilog / SystemVerilog** 的 VS Code 插件：语法高亮、信号 / module / task / function 跳转、task / function 调用层次、可视化的连接关系图、层次组成树、完整版的内嵌 Surfer 波形查看（`.vcd` / `.fst` / `.ghw`），以及由实例生成包装 module（wrapper）。

> [!IMPORTANT]
> **本插件主要由 AI 生成。**
> 代码、语法定义、测试与文档绝大部分由一个 AI 编程助手（opencode）在人类指导下迭代产出，人类负责提出需求、评审与验收。AI 生成的代码可能包含错误或不完整之处，**在用于生产 / 流片流程之前请自行审计**。设计与实现细节见仓库中的 `DESIGN.md`。

---

## 功能

- **语法高亮**：自带的 TextMate 语法（`syntaxes/`），覆盖 Verilog-1995 / 2001 与 SystemVerilog；另有语言配置（注释、括号、折叠、缩进）。可选**语义高亮**：按语义分析区分 module 类型、实例名、端口、信号、参数、函数、genvar、typedef / 类型名等。注释统一为绿色（深色主题 `#6A9955`、浅色主题 `#008000`）：扩展在 `configurationDefaults` 里给三个注释 scope 设了默认色，不跟随主题的注释色（不少主题把注释画成灰的）；想换回主题色或自定义，用 `editor.tokenColorCustomizations` 覆盖即可。标识符也由扩展兜底着色（信号 / 端口 / 参数 / 实例名 `#9CDCFE`、module / 类型 `#4EC9B0`、函数 / 任务 / 系统函数 `#DCDCAA`、enum 成员 `#4FC1FF`，浅色主题对应 `#001080` / `#267F99` / `#795E26` / `#0070C1`）：不少主题（例如内置的 Dark (Visual Studio)）根本不给 `variable` / `entity.name` 上色，声明过的信号会跟正文一样白；语义 token（`hdlSignal` 等）也设了同一套默认色，因为语义样式优先于 TextMate。想完全跟随主题，用 `editor.tokenColorCustomizations` 与 `editor.semanticTokenColorCustomizations` 覆盖。
- **跳转与导航**：定义跳转（Go to Definition）、引用（Find References）、重命名（Rename）、悬停（Hover）、文档符号（Document Symbols），基于**全工作区索引 + 层次化名字解析 + 类型化符号身份**，跨文件、跨 generate / 块作用域均可解析。身份与位置取自真实 `parseSource` 发出的元数据：`symbolId` 关联声明与引用，`ownerClass`、修饰符与 `declRange`/`defRange` 定位类成员，`ClassMeta` 的 `extendsName`/`implementsNames` 给出继承链。class 方法与 package function 按作用域查找，类外方法定义（`function void C::f()` / `task C::f()`）与类内声明互相关联；`this.f()` / `super.f()` / 声明类型对象的 `obj.f()` / `pkg::f()` 等带类型的接收者链可沿声明类型解析到目标方法或函数，并统一参与定义、引用、重命名与悬停。
- **信号 / 模块 / task/function 追踪**：光标放在信号、端口或模块/实例名上，`F3` 向顶层逐跳追踪，`F4` 向叶子逐跳追踪，自动按光标内容分派。光标压在**信号**上时始终按信号追踪，包括例化连接里的信号（如 `.sum(alu_sum)` 的 `alu_sum`）；只有实例名和例化语句里的模块类型名才算 module/实例位置。**信号**：`F3` 信号的使用处先到本模块的声明处，端口声明处再跨到上级模块里例化本模块的实例；`F4` 分两步，先在当前模块内落到连着该信号的子实例连接处，再进入子模块的端口声明；到最底层（叶子端口，或没有子实例连着的信号）时最后一跳落在该模块体里信号被使用的位置。**模块**：`F3` 向上逐级走，每一级有两个位置——module 的**实现位置**（它的定义名）和**它被例化的位置**（父文件里那条例化），一跳一个位置、依次经过：光标在 module 定义名上时跳到**它被例化的位置**（被多处例化时列表选择），光标在例化处（实例名或例化语句里的模块类型名——这些位置都算**被例化的 module**，不算当前 module）时跳到**包含它的那一级 module 的实现位置**，再按一次 `F3` 就从那里跳到**那一级 module 被例化的位置**；一路到顶层，顶层无人例化时无目标。`F4` 逐级向下走，每一级同样有两个位置——子 module 的**例化位置**（当前文件里那条例化）和它的**实现位置**（定义处），一跳一个位置、依次经过：光标停在别处（module 定义名、空行、空白处等）时，候选是**当前所在 module 的子模块**，跳到**它被例化的位置**（当前文件里那条例化；有多个子模块时列出让你选）；光标停在例化处（实例名或例化语句里的模块类型名）时，那一个实例只指向一个 module，直接跳到**被例化 module 的实现文件**（它的定义处），不弹列表；于是一条向下的链是「当前 module 的实现位置 → 子 module 的例化位置 → 子 module 的实现位置 → 孙 module 的例化位置 → …」，每一级都看得见它的例化点和它的实现；当前 module 是个**叶子 module**（一个子模块都没有）时，改为跳到**该 module 自己的定义处**。**task/function**：`F3` / `F4` 与 module 追踪同一套逐跳规则——光标在子程序定义名上时，`F3` 列出调用它的位置（module 级调用归到所在 module），`F4` 列出它体内调用的子程序；光标在调用点上时，`F3` 跳到直接包含它的子程序定义（module 级调用跳到所在 module），`F4` 跳到被调用子程序的定义。支持 `import` / `pkg::` 解析、`if` / `for` / `return` 里的调用、不带括号的 task enable、module header 参数默认值里的调用，以及 class 方法 / package function 调用（`this.f()` / `super.f()` / 声明类型对象的 `obj.f()` / `pkg::f()`，`super` 落到父类方法，类外方法体与类内声明按同一符号身份关联）；调用点由 parser 发出的类型化调用元数据（`receiverPath`、`callKind`、`targetSymbolId` 与 `owner`/`ownerRange`）描述，调用层次由 VS Code 原生 Call Hierarchy（`HDL: Show Call Hierarchy`）按需逐级展开，条目按这些元数据分组，声明、类外定义与调用点归到同一符号。每次只跨一跳，结果唯一时直接跳到对应位置，有多个目标时弹出列表选择，可从落点继续追踪，连按即可走到顶 / 到底。
- **全局搜索 module**：复用 VS Code 原生的「Go to Symbol in Workspace」（`Ctrl+T` / macOS `Cmd+T`，即命令面板的 `#` 前缀输入框），全工作区每个 module 定义都会出现在该框里，可按名字或文件路径模糊搜索（空格分隔多词、逐词子序列匹配），确定后跳到实现文件并把光标落在 module 名上。每处定义各占一行，因此同名 module（如 RTL 与黑盒 stub）也能按路径区分。命令面板里的 `HDL: Go to Module` 也直接调起同一个系统框。
- **连接关系图**：SVG 交互式 webview。一个 module 一个容器框、信号是框内的行，边表示端口连接与网络。默认按层次分列布局（可切换力导向），支持缩放 / 平移 / 拖拽、按信号搜索（顶部全局搜索，以及**每个 module 框 header 内的搜索框**（居中放在实例名与 module 名之间；输入后按 Enter 才开始搜索，范围只限本框自己的信号（含未接到下级端口的内部信号）与它的直接子模块：原有画面保持不变，只把匹配到的框/信号行新增进来并高亮——不整组带出，搜一个模块名不会把它的全部信号行都拉进来，也不下钻孙辈，同时自动展开被分页或信号上限藏起来的匹配））、只看选中子树、折叠信号行与子树，以及沿实例层级上下钻取。
- **拓扑图（Topology）**：把一个 module 画成一张三列示意图——**输入端口在最左、它例化的子模块在中间、输出端口在最右**，连线全部按**网络身份**推导而不是按源码顺序：`input → 实例`、`实例 → output`、`input → output` 直通、`实例 → 实例` 都由同一次网络遍历得出，`assign` 只是缓冲（两侧同名）时画实线，跨过 `assign` 的表达式（如三目）画虚线并在中点标出右侧表达式，因此 `assign carry = dp_carry;` 是一条直连、而 `assign result = sel ? a : b;` 能看出结果来自哪个选择。**跳转**：左上角面包屑可回到任意上级 module 和设计顶层，点任意子模块框进入它的图，点标题打开当前 module 源码——面板内原地跳转，导出的文件里则变成 `vscode://file/...` 链接。**颜色**：输入信号统一一色、输出信号统一另一色，每个不同的子模块一种颜色（同一 module 的两个实例同色），深浅主题各一套。**信号显示**：可切换 `Signals`（全部列出）、`Hide`（只留子模块框，信号名收缩到两侧边栏）、`Bundle`（按方向合并：`inputs`、`inout`、`outputs` 各一根总线，子模块框内按 in/out/inout 各合成一根线，**每两根合并线之间只画一根带箭头的线**——帧的总线到每个子模块、每个子模块到帧的总线、两个子模块之间都只有一根，端口名收进 tooltip）。**箭头**：每根线尾都带一个方向箭头，线尾停在目标表面上（子模块框的边框、输出总线的挂条边），所以箭头露在图形外面、不会被框或总线盖住。**当前模块的边界框**：整张图只有一个圆角实线框——它画出当前 module 自己的边界，左边框切在输入框的正中间、右边框切在输出框的正中间，于是输入/输出的框被边界线切一半、端口像挂在模块边上，子模块都画在这个框里，框的上下还各留出一点空白（不贴着端口和子模块）；叶子 module（没有子模块）也有这个框。**两种生成**：右键 `HDL: Generate Topology SVG (Current Module)` 生成当前 module 的单张自包含 SVG；`HDL: Generate Topology SVGs (Current Module + Submodules)` 按层次为每个 module 实例各生成一张、用相对文件名互相链接（同一 module 的不同实例各得一张，文件名按实例路径去重）。生成受 `hdl.connectView.topology.maxDepth`（`0` = 不限）与 `topology.filterModules`（被过滤的 module 不生成、其整棵子树也不生成）控制。导出的 SVG **不含脚本**，可直接放进 wiki / issue / 文档。
- **资源统计（寄存器数量 / 位宽 / 组合逻辑级数 CSV）**：`HDL: Export Resource Statistics (CSV)` 从光标所在 module（或选择顶层 module）开始，按源码声明与过程赋值统计存储，不按综合优化后的结果。只有实际落在时序过程中、且其值在过程结束后仍可观察的写入才算寄存器：`always_ff`、带 `posedge` / `negedge` / `edge` 的 `always`、以及 `always_latch` 中的非阻塞写入、输出端口、被其他过程或连续逻辑读取的写入，以及自更新写入；时钟过程中只在本过程内写后读的阻塞临时量按组合逻辑处理，不计寄存器。只在 `always_comb`、`always @*`、无沿 `always` 或连续 `assign` 中出现的 `reg` / `logic` 不算寄存器。存储器数组的 unpacked 维度乘元素数，packed 维度与类型维度乘位宽（例如 `reg [7:0] mem [0:3]` = 4 个 / 32 位）。报告递归展开子模块，每行同时给出本实例（`self_*`）、下级合计（`submodule_*`）与总计（`total_*`），未找到的模块保留为 `miss` 行并继续计入父级总数；循环与深度/实例预算截断分别标 `cycle` / `truncated`。实例的 `#(...)` 参数覆盖会参与位宽计算，包括 `parameter type T = logic [WIDTH-1:0]` 这类类型参数——`T` 会按实例覆盖后的 `WIDTH` 取宽。CSV 还给出组合逻辑最大级数：按组合赋值依赖链计数，存储写入是边界，上述非存储阻塞临时量仍参与组合级数链，`self_comb_depth` 是本模块内部最长链，`submodule_comb_depth` 是子树中最深链，`total_comb_depth` 取两者最大值。导出的 CSV 一行一个层次节点，列依次为 `path,module,file,depth,status,self_registers,self_register_bits,submodule_registers,submodule_register_bits,total_registers,total_register_bits,self_comb_depth,submodule_comb_depth,total_comb_depth,instances,missing_modules`。另提供 `HDL: Export Register Details (CSV)`：按层次顺序，每个模块先输出一行汇总（与该模块的非详细 CSV 行相同），随后是该模块的存储声明行；每个存储声明一行（unpacked 数组不再展开成 `mem[0]`、`mem[1]`），声明行 `path` 是“实例路径.信号名”，`self_registers` 固定为 1，`self_register_bits` 是该信号全部 unpacked 元素的总位宽（例如 `reg [7:0] mem [0:3]` = 32）；其余列（`submodule_*`、`total_*`、组合级数、`instances`、`missing_modules`）与同一 module 的非详细 CSV 行相同。
- <!-- lite:remove -->**波形查看器（Surfer）**：内嵌的 Surfer 运行时随包放在 `surfer/`，以 VS Code 自定义编辑器（`rtlens.surferWaveform`）打开波形文件，也可从命令面板打开；支持 VCD / FST / GHW。鼠标左键单击与中键单击各设置一条游标，两条都设置后右下角状态栏自动显示它们之间的绝对时间差（`Δ`），按当前时间单位 / 格式显示，可用右键菜单切换；左键按住拖动会在释放时把所选时间范围放大（默认主键拖拽行为为 `Zoom to selection`），按住 Shift 的左键拖拽仍设置游标，Command+左键（Windows/Linux 下为 Ctrl+左键）与中键拖拽仍走罗盘手势。在 HDL 编辑器里把光标放到信号上执行 "Add Signal at Cursor to Surfer Waveform"，会把光标下的名字与当前实例路径通过注入的 `AddVariables` 消息送进 Surfer，按层次名匹配要显示的变量。所有运行时资源都随 VSIX 分发，不依赖 CDN，可离线使用。RTLens 自身的 TypeScript 代码保持 MIT；随包的 Surfer 运行时是 EUPL-1.2，见 `THIRD_PARTY_NOTICES.md`。<!-- /lite:remove -->
- **组成树（Composition）**：侧边栏 webview，展示 module 之间的例化关系，可跳转到源码。根固定在整个设计上：设置了 `hdl.connectView.topModules` 就从该顶层 module 展开，未设置则自动向上找到包含**当前所在 module** 的设计顶层。切换文件时**树不搬家**（只有换到另一份设计才重建），而是**自动定位并高亮**当前文件对应的 module 行——展开沿途、滚动到它并加高亮，可在整个设计里随时看清自己编辑的 module 处在什么位置；打开或切换文件定位时，除目标路径外的其他分支会自动折叠（同一文件内移动光标不影响手动展开的层次）。层次的深度与实例数由**独立的** `hdl.connectView.composition.maxDepth` / `composition.maxInstances` 控制，默认都为 `0`（不限制），与连接图等使用的全局 `maxDepth` / `maxInstances` 互不影响。**层次化显示 + 逐级展开/折叠**：每行带缩进与折叠三角，每一级默认**折叠**，点三角逐级展开/折叠，可一直展开到叶子 module；下级一次性全部列出，不分页。**标题栏全局展开/折叠**：视图右上角的按钮一按即把整棵例化树全部展开或全部折回根部，图标会随当前状态自动在 `Expand all` / `Collapse all` 之间切换（原来占这个位置的 `Show Connectivity Graph` 按钮移到了该视图的行内右键菜单与命令面板）。**刷新索引**：新增（或改动）module 及其子层次后，点视图标题栏的刷新按钮重扫工作区，组成树会**从最新索引重建**并把新增的层次（含子层）显示出来。**模块过滤**：用 `hdl.connectView.composition.filterModules` 填要过滤的条目、`composition.filterMode` 选模式——条目可以是 **module 名**（按被例化的 module 名匹配，名字优先）、**文件路径**（过滤该文件里定义的所有 module）或**目录路径**（过滤其下递归定义的所有 module），相对路径按每个 workspace folder 解析、绝对路径原样使用；模式 `1` 保留被过滤 module 的实例行、只隐藏它下面的子模块（当叶子显示并标 `filtered`）；模式 `2`（默认）连实例行及整棵子树一起隐藏，改这个设置在**当前屏幕上立即生效、不需要重扫工作区**，被隐藏的子树也**不会被展开**、因此不占用 `composition.maxInstances` 的实例预算。**搜索**：顶部输入框对实例名 / module 名做模糊（子序列）匹配并高亮命中字母，查询可用空格分隔多个词（每个词各作子序列匹配、全部命中才算命中，如 `u mid` 命中 `u_mid`），只保留命中行及其祖先并自动展开这条路径，清空即恢复整棵树——与 Nets 视图同一套搜索。**按需懒加载**：整棵树不再一次性建好再传给界面，而是**打开哪一层才建哪一层**——只发根行，点开某个层级时后台只材料化这一层并把它的子行补进来。这样即便层次默认不限深、不限实例（几万、几十万节点），初始视图也只是一行、光标移动只更新高亮而不重建，编辑器里再加 module 也不会因为一次编辑就重发整棵树。注意搜索此时只覆盖**已经展开**的层级（没打开的层还没有行）。
- **Net 视图与问题视图**：列出网络与解析过程中的告警（未声明信号、缺失 module、被丢弃的 typedef 等）。
- **包装 module 生成**：从图中或光标处的实例生成 wrapper 源码，支持四种模式 —— `Auto`、`Flatten`（内联展开）、`Compose`（保留实例、重建接线）、`Stub`（例化并原样引出端口）。生成结果先预览，写盘需要显式 "Save As" 确认。
- **分类数据库**：把设计固化成一组可落盘、可 diff 的 JSON，按职责分类放在每个工作区 `.vscode/rtlens/` 下——`index.json`（模块定义 + 例化边）、`hierarchy/`（v4 层次库：`current.json` manifest + 256 个按 module 名哈希的分片，组成树按需读取）、`graph.json`（各顶层默认连通图）、`relations.json`（信号读写 + module 间端口连接）。支持增量（只重算变动文件及其依赖）与全量刷新，由底部状态栏一个 `RTLens DB` 按钮一键更新；关闭自动更新时仅手动刷新或文件集合相关设置变化才重建。`index.json` / `graph.json` 是 artifact（可检视，不接线回读）。激活时不扫描、也不预读层次库；首次索引就绪后才校验指纹并读取 manifest，组成树首屏只加载根及其直接子级。

## 视图

活动栏中的 **RTLens** 容器包含三个视图：

| 视图 | 说明 |
|------|------|
| Composition | module 层次组成树（自动定位并高亮当前 module、可展开/折叠、可模糊搜索） |
| Nets | 网络列表（信号/端口）；支持在侧边栏内直接模糊搜索（查询可用空格分隔多个词，逐词子序列匹配、全部命中才显示） |
| Problems | 索引 / 解析告警 |

## 命令

| 命令 | 说明 |
|------|------|
| `HDL: Refresh Index` | 重建工作区索引 |
| `HDL: Retry Full Index (clear safe mode)` | 清除安全模式并重新扫描整个工作区；上次索引在扫描/加载数据库时被宿主杀死后，启动会进入安全模式（最多 500 个文件、跳过数据库） |

| `HDL: Refresh Signal/Module Database` | 刷新分类数据库（`.vscode/rtlens/` 下的 `index.json` / `hierarchy/` / `graph.json` / `relations.json`），支持增量或全量 |
| `HDL: Show Connectivity Graph` | 打开选中实例的连接关系图 |
| `HDL: Expand All in Composition` | 展开组成树的全部层次（组成视图标题栏按钮） |
| `HDL: Collapse All in Composition` | 折叠组成树的全部层次（组成视图标题栏按钮） |
| `HDL: Show Connectivity Graph for Current Module` | 打开光标所在 module 的图（快捷键 `Ctrl+Alt+G` / macOS `Cmd+Alt+G`） |
| `HDL: Show Module Topology` | 打开光标所在 module 的拓扑图面板（三列示意图，可逐级上下钻取） |
| `HDL: Generate Topology SVG (Current Module)` | 把当前 module 的拓扑图导出为一张自包含 SVG（子模块框链到定义处） |
| `HDL: Generate Topology SVGs (Current Module + Submodules)` | 按层次为当前 module 及所有下级 module 各导出一张 SVG，互相用相对文件名链接 |
| `HDL: Export Resource Statistics (CSV)` | 从光标所在 module（或选择顶层 module）递归统计寄存器数量、总位宽与最大组合逻辑级数，按层次逐行导出 CSV；未找到的子模块标记 `miss` |
| `HDL: Export Register Details (CSV)` | 从光标所在 module（或选择顶层 module）逐个模块与存储声明导出寄存器明细；每个模块一行汇总，随后是该模块的声明行，声明行 `self_registers` 固定 1，`self_register_bits` 为该信号总位宽 |
| `HDL: Set Graph Root to Current Module` | 把图根设为当前 module |
| `HDL: Generate Wrapper Module for Instance` | 由实例生成包装 module |
| `HDL: Trace Up (signal, module or subroutine)` | 从光标处的信号、module 或 task/function 向顶层逐跳追踪（快捷键 `F3`） |
| `HDL: Trace Down (signal, module or subroutine)` | 从光标处的信号、module 或 task/function 向叶子逐跳追踪（快捷键 `F4`） |
| `HDL: Show Call Hierarchy` | 打开光标处 task/function 的原生调用层次，条目显示所在文件，逐级展开调用者与被调用者 |
| `HDL: Reveal Current Module in Composition Tree` | 在组成树中定位当前 module |
| `HDL: Copy Hierarchical Path of Current Instance` | 复制当前实例的层次路径 |
| `HDL: Go to Module` | 调起系统「Go to Symbol in Workspace」框（`Ctrl+T` / macOS `Cmd+T`），全工作区 module 可模糊搜索并跳到实现文件 |
| <!-- lite:remove -->`HDL: Open Waveform in Surfer Waveform Viewer` | 在内嵌 Surfer 自定义编辑器中打开 `.vcd` / `.fst` / `.ghw` 波形文件 |
| `HDL: Add Signal at Cursor to Surfer Waveform` | 把光标下的信号名与当前实例路径作为 `AddVariables` 消息发给已打开的 Surfer 面板 |
| `HDL: Toggle Surfer Menu` | 切换 Surfer 面板的菜单栏显示<!-- /lite:remove --> |

## 设置

| 设置 | 默认值 | 说明 |
|------|--------|------|
| `hdl.connectView.files` | `["**/*.{v,sv,svh,vh,vlt}"]` | 参与索引的文件 glob（相对各工作区文件夹） |
| `hdl.connectView.includeDirs` | `["include","inc","../include","../inc"]` | 查找 `` `include `` 的额外目录 |
| `hdl.connectView.exclude` | `["**/tb/**","**/testbench/**","**/*_tb.v","**/*_tb.sv","**/build/**","**/output/**"]` | 排除的 glob；默认排除 testbench，因为它们通常是层次树的叶子 |
| `hdl.connectView.topModules` | `[]` | 显式顶层 module 名；为空时自动推断（从未被例化的 module）。设置后组成树从该顶层展开整个设计；为空则从当前所在 module 开始 |
| `hdl.connectView.maxDepth` | `32` | 层次展开的最大深度（防止递归 generate 死循环）。作用于连接图、wrapper 等全局层次 |
| `hdl.connectView.maxInstances` | `20000` | 单次展开实例化的层次节点上限 |
| `hdl.connectView.maxFiles` | `20000` | 工作区扫描最多索引的文件数；超出后停止扫描并在状态栏提示，防止超大工作区耗尽扩展宿主内存。需要索引更多文件时调大 |
| `hdl.connectView.composition.maxDepth` | `0` | 组成树（左侧层次）自己的展开最大深度，独立于 `maxDepth`；`0` = 不限制（自例化的递归 module 仍由环检测拦下） |
| `hdl.connectView.composition.maxInstances` | `0` | 组成树单次展开的实例行上限，独立于 `maxInstances`；`0` = 不限制 |
| `hdl.connectView.composition.filterModules` | `[]` | 要从组成树里过滤掉的条目：module 名（优先）、文件路径（该文件内定义的所有 module）或目录路径（其下递归定义的所有 module）；相对路径按 workspace folder 解析，绝对路径原样使用；配合 `composition.filterMode` 决定隐藏范围 |
| `hdl.connectView.composition.filterMode` | `2` | 过滤模式：`1` = 保留被过滤 module 的实例行、只隐藏它下面的子模块（实例当叶子并标 `filtered`）；`2` = 连实例行及其整棵子树一起隐藏（默认，过滤后整行消失） |
| `hdl.connectView.topology.maxDepth` | `0` | 批量导出拓扑 SVG 时的层次深度（当前 module 为 0 层）；`0` = 不限，自例化的递归 module 由环检测拦下 |
| `hdl.connectView.topology.filterModules` | `[]` | 拓扑图与导出里要跳过的条目：module 名（优先）、文件路径（该文件内定义的所有 module）或目录路径（其下递归定义的所有 module）；相对路径按 workspace folder 解析，绝对路径原样使用。被过滤的 module 不画框、也不生成它的 SVG，其子树同样不生成 |
| `hdl.connectView.topology.signalMode` | `all` | 拓扑图默认的信号显示：`all` 全部列出、`hidden` 只留子模块框、`bundled` 按方向合并成 `inputs` / `inout` / `outputs` 各一根总线，子模块按 in/out/inout 合并且每两根合并线之间只画一根线 |
| `hdl.connectView.graph.maxNodes` | `800` | 连接图渲染的节点上限，超出后退化为邻域视图 |
| `hdl.connectView.graph.showContainment` | `false` | 在连接图中显示父子包含边 |
| `hdl.connectView.graph.maxSignalsPerGroup` | `40` | 每框信号行上限；按顺序先留实例端口连线、再 `assign` 两端、最后端口声明，超出的收进 `...`（点击逐页放开，设 `0` 全部显示） |
| `hdl.connectView.defaultChildLimit` | `40` | 连接图里每个 module 框一页画出的下级子框数：超出后框内出现一行 `more children`，点击补一页下级并顺带放行一页节点预算（与信号 `...` 行各自独立）。组合树不分页，靠展开/折叠 |
| `hdl.connectView.followDefinition` | `true` | 在实例名上按 F12 跳到其 module 定义；关闭则在组成树中定位 |
| `hdl.connectView.enableSemanticHighlighting` | `true` | 启用语义高亮（实例名、端口名、声明信号等） |
| `hdl.connectView.databasePaths` | `[]` | 额外参与索引与数据库的路径或文件；相对路径按各工作区文件夹解析，绝对路径原样使用。目录按 `files` 递归扫描，文件直接索引 |
| `hdl.connectView.databasePathsOnly` | `false` | 勾选后只扫描 `databasePaths` 指定的路径与文件，跳过当前打开的工作区；不勾选则在配置项之外同时扫描工作区 |
| `hdl.connectView.autoUpdateDatabase` | `true` | 索引文件改动时自动增量更新分类数据库（`.vscode/rtlens/` 下的 `index.json` / `hierarchy/` / `graph.json` / `relations.json`）；关闭后仅由手动刷新命令、或 `files` / `includeDirs` / `exclude` / `databasePaths` / `databasePathsOnly` 变化时重建 |

## 快速开始

1. 用 VS Code 打开包含 `.v` / `.sv` 源文件的工作区。扩展在打开 HDL 文件时激活；打开文件只解析该文件供大纲使用，工作区索引等到首次跨文件功能（定义 / 悬停 / 引用 / Nets / 组成树 / 问题）才建立，不在启动时扫描整个工作区。若上次索引在扫描或加载数据库时被宿主杀死，下次激活会进入安全模式（最多 500 个文件、跳过数据库读取与自动刷新），确认工作区规模后执行 `HDL: Retry Full Index` 退出。组成视图隐藏时只记住当前文件与光标，不解析缓冲区；点开视图后才解析并定位到当前 module。
2. 在编辑器中把光标放到某个 module 或实例上，按 `Ctrl+Alt+G` 打开连接关系图。
3. 或在 **Composition** 视图里点击某行跳到源码，再用命令面板的 `HDL: Show Connectivity Graph` / `HDL: Generate Wrapper Module`。
4. 若默认排除规则不适用，调整 `hdl.connectView.files` / `hdl.connectView.exclude` 后执行 `HDL: Refresh Index`。
5. 分类数据库保存在工作区的 `.vscode/rtlens/`（`index.json` / `hierarchy/` / `graph.json` / `relations.json`），底部状态栏的 `RTLens DB` 按钮可手动刷新（增量或全量）。默认（`hdl.connectView.autoUpdateDatabase` 开启）会在索引文件改动后自动增量更新；激活时不扫描、不预读，首次索引就绪后才校验指纹并读取层次库，且只读不写。关闭该设置后，只有手动刷新、或文件集合相关配置（`files` / `includeDirs` / `exclude` / `databasePaths` / `databasePathsOnly`）变化时才会重建。
6. <!-- lite:remove -->打开 `.vcd` / `.fst` / `.ghw` 文件，它会在内嵌的 Surfer 自定义编辑器里打开；随后在 HDL 源码里把光标放到想看的信号上，执行 `HDL: Add Signal at Cursor to Surfer Waveform`，该信号会按当前实例路径加入 Surfer 的波形列表。<!-- /lite:remove -->

## 开发

需要 Node.js、npm 与 Python 3。打包使用 `@vscode/vsce`（通过 `npx` 按需获取，不写入依赖）；重新构建 Surfer 运行时另需 Rust + trunk，但默认 `make` 只在工具链齐全时重建，缺失时跳过重建并使用已通过 provenance 校验的预编译资源，不安装工具链，也不会因此打包失败；强制重建用 `make surfer-wasm`。

```bash
npm install
npm run compile     # tsc -p ./
npm test            # 编译 + 单元测试（node --test out/test/）
npm run check       # 编译 + 单元测试 + fixture 端到端检查
npm run package     # vsce package
python3 scripts/test_vsix_verify.py   # VSIX 内容校验器单测
python3 scripts/test_shell_compat.py  # 构建脚本的 POSIX sh 兼容性单测
```

或使用 Makefile（`make` 默认目标 = 编译 + 测试 + 打包两个变体 + 校验）：

```bash
make                # 编译 + Node 单测 + 脚本测试 + e2e + 打包并校验两个 vsix
make contents       # 列出完整版 vsix 会打进去的文件
make contents-lite  # 列出精简版 vsix 会打进去的文件
make vsix-verify    # 校验两个 vsix 的内容（依赖 package）
make test-scripts   # 运行 Python 脚本测试（vsix-verify / POSIX sh 兼容性）
make check          # 编译 + Node 单测 + 脚本测试 + e2e
make surfer-wasm    # 显式重建 Surfer wasm（需 Rust + trunk；默认打包在缺失时跳过）
make install        # 打包完整版并安装到本地 VS Code（需要 PATH 上有 code）
make help           # 列出所有目标
```

`make` 产出两个包：

| 变体 | 扩展 id | 产物 | 内容 |
|------|---------|------|------|
| 完整版 | `local.rtlens` | `dist/rtlens-<version>.vsix` | 含 `surfer/` 波形运行时与 Surfer 自定义编辑器 |
| 精简版 | `local.rtlens-lite` | `dist/rtlens-lite-<version>.vsix` | 不含 Surfer 运行时 / 代码，没有波形查看器 |

精简版由 `src/tools/build-lite.ts` 在 `dist/staging/rtlens-lite/` 生成一份改写了 `package.json`（删掉 Surfer 贡献与构建脚本）和 `.vscodeignore` 的暂存树后打包，**不改动仓库里被跟踪的 `package.json`**。暂存树没有 `tsconfig.json`，若保留 `vscode:prepublish`，`vsce` 会在打包前重跑 `tsc -p ./` 并失败。`make vsix-verify` 直接调用仓库里的 `scripts/vsix-verify.py`，用 Python 标准库 `zipfile` 读两个 vsix（环境里没有 `unzip`）：确认完整版带 `extension/surfer/index.html` 与 `surfer_bg.wasm`，精简版没有任何 `extension/surfer/` 条目、没有 `out/vscode/surferPanel.js`，且精简版 manifest 名为 `rtlens-lite`、不含 `scripts`、不再包含 `wave-file` / `rtlens.surferWaveform` / Surfer 命令 id；校验器不再在打包时动态生成到 `dist/`。

`scripts/*.sh` 是 POSIX sh 脚本（`#!/bin/sh`），从 sh / bash / zsh 等交互 shell 调用 `/bin/sh` 执行；构建脚本的兼容性由 `scripts/test_shell_compat.py` 用桩命令验证，不会触发真实 wasm 重建或工具链下载。默认打包会先探测构建环境，缺失时打印跳过提示并继续用 `surfer/` 里的预编译资源打包；`surfer-assets-check` 始终执行，只有资源与 `surfer/ASSET_PROVENANCE.txt` 不一致才失败。

离线环境可用本地 vsce：`make vsix VSCE=./node_modules/.bin/vsce`。

### 项目结构

```
src/
  core/       # 与 vscode 无关的纯函数：lexer / parser / ast / resolve / graph / generator / hierarchy …
  core/variant.ts # 完整版 / 精简版判定（按 context.extension.id 决定是否启用 Surfer）
  vscode/     # 扩展宿主层：indexService / providers / graphPanel / generate / views / config
  test/       # 单元测试（大部分不依赖 vscode；需要时用 vscodeStub 桩）
  tools/e2e.ts# 基于 test/fixtures 的端到端检查
  tools/build-lite.ts # 生成不含 Surfer 的暂存树（改写 package.json / .vscodeignore）
scripts/      # POSIX sh 构建脚本、vsix-verify.py 与对应 Python 单测（不进 VSIX）
syntaxes/     # TextMate 语法
resources/    # 图标（活动栏单色蒙版 SVG + marketplace 彩色 PNG）
test/fixtures # 端到端测试用的 Verilog/SystemVerilog 例程
surfer/       # 随完整版 VSIX 分发的预编译 Surfer 运行时（来源见 ASSET_PROVENANCE.txt）
vendor/surfer/# 固定版本的 Surfer 源码 submodule，不进 VSIX
dist/staging/rtlens-lite/ # 精简版打包前的暂存目录（由 make package-lite 生成）
THIRD_PARTY_NOTICES.md # 第三方许可说明（完整版的 Surfer 运行时为 EUPL-1.2）
licenses/EUPL-1.2.txt  # EUPL-1.2 许可全文
```

设计原则：**零原生依赖**（不引入需要 node-gyp 的模块）、**Webview 资源随包分发**（不依赖 CDN，可离线使用）、**容错优先**（解析器永不抛异常，遇到不认识的语法就跳过，保证半成品文件下索引仍可用）。

## 已知限制 / 非目标（v0.1）

- 不做完整的 IEEE 1800 elaboration、类型检查与时序检查。
- 宏（`` `define ``）只做有限展开，`` `ifdef `` 内的死代码不做符号剔除。
- 不展开 UVM / constrained random 的对象图、工厂（factory）与配置数据库（config DB）；class 方法与 package function 可参与跳转、追踪与调用层次，但不建模 UVM 运行时行为。
- 不调用外部编译器（iverilog / verilator 等）。
- <!-- lite:remove -->Surfer 运行时资源由 `scripts/rebuild-surfer-wasm.sh` 从 vendored submodule 固定 commit `753d9d41b0afb374d03273f7082e74b7b55205f7` 用 trunk 重建（基于上游 `c2d17a6457bba6204143f3c6f7fd3c58cf893837` 的本地补丁，把 `default_variable_name_type` 改为 `Local`、`hierarchy_style` 改为 `Tree`、`focus_highlight` 改为 `Background`，并包含 Ctrl 多选、所有选中信号名与背景统一高亮、计算信号表达式默认用 `&` 预填、计算信号结果位宽推断（1 位表达式显示高低电平）、计算信号源边沿不再出现多余竖线、主键拖拽选段缩放（左键单击仍设游标、Shift+左键仍设游标、Command+左键（Windows/Linux 下为 Ctrl+左键）与中键仍走罗盘手势）、字段级高亮、位宽拆分命名、右下角游标时间差显示、展开字段重复点击保持选中与平台编译告警清理）；默认打包只在工具链齐全时重建，缺失时用预编译资源继续打包；宿主在 webview setup hooks 里把 `vendor/surfer/default_config.toml` 作为 `SetConfigFromString` 消息注入，使这些默认值在 WASM 中同样生效，`surferPanel.test.ts` 逐字节核对注入的配置。
- `surfer_bg.wasm` 约 15.6 MB，VSIX 体积会明显增大。
- 按名字注入信号依赖波形里的层次名与 HDL 里的实例路径一致；名字对不上时 Surfer 里不会出现对应变量。
- 随包的 Surfer 资源是 EUPL-1.2（见 `THIRD_PARTY_NOTICES.md` 与 `licenses/EUPL-1.2.txt`），RTLens 自己的代码仍是 MIT。<!-- /lite:remove -->
- 精简版（`rtlens-lite`）没有波形查看器，也不含 `surfer/` 运行时与相关代码；完整版与精简版同时安装时，命令面板里会出现两份 `hdl.connectView.*` 条目——除 Surfer 外的命令 id 在两个变体里**故意保持相同**。

## License

RTLens 自身的 TypeScript 代码是 MIT（`package.json` 的 license 保持 MIT，见 `package.json`）；完整版随包分发的 `surfer/` 下的 Surfer 运行时是 EUPL-1.2，见 `THIRD_PARTY_NOTICES.md` 与 `licenses/EUPL-1.2.txt`；精简版不含 Surfer 运行时，只有 MIT 部分。
