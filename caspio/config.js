/**
 * Caspio 内容脚本 · 配置与命名空间
 *
 * Caspio 页面的内容脚本在 v2.0.0 由一个 1900 多行的文件拆成了若干个按职责划分的文件，
 * 由 manifest.json 的 js 数组按顺序加载到同一个隔离世界里：
 *
 *   shared/common.js        键名、纯函数、storage / 消息的安全封装（与后台、目标页共用）
 *   caspio/config.js        本文件：命名空间、DataPage 配置
 *   caspio/queue-policy.js  调度规则与故障策略（纯逻辑，可单测）
 *   caspio/store.js         storage 的内存镜像、日志更新、不受后台降速影响的计时
 *   caspio/dom.js           结果表扫描、行定位、行标记、DOM 等待工具
 *   caspio/ajax-engine.js   档位 2：AJAX 直连引擎
 *   caspio/ui-engine.js     档位 1：UI 模拟引擎（回退）
 *   caspio/waf.js           AWS WAF 安全质询的静默恢复
 *   caspio/status-bar.js    页面顶部状态条、失败重试、日志导出触发
 *   caspio/scheduler.js     调度器与单条操作的提交流程
 *   caspio/main.js          初始化与事件监听
 *
 * 各文件都是一个立即执行函数，通过全局命名空间 CaspioAssistant（下文简称 CA）互相引用。
 * 命名空间挂在隔离世界的全局对象上，Caspio 页面自己的脚本看不到它。
 * 文件之间的调用都发生在函数体内（运行时才查找 CA.xxx），因此只有“加载时就执行”的 main.js
 * 需要排在最后，其余文件的先后顺序不影响正确性。
 */
(function (CA, S) {
  "use strict";

  /* ====== 多 DataPage 配置 ====== */

  /**
   * 不同 Caspio DataPage 的审批配置表。
   *
   * 各字段含义：
   * - inlineEditField: 内联编辑表单中审批下拉框 <select> 的 name 属性（UI 引擎使用）。
   * - options: 目标页面工具栏中展示的审批按钮列表（随会话传给后台与目标页）。
   *     同时也是“合法审批值”的白名单：提交前会核对操作的审批值在这个列表里，
   *     防止把别的 DataPage 的审批值写进本页面的审批字段。
   * - approvalLabel: 审批列在结果表中的列名关键字（不区分大小写的包含匹配，用来忽略列名里的 emoji）。
   *     提交成功后用它找到该行的审批单元格并写入服务器回读的值，让 Caspio 表格直接显示已保存的结果；
   *     若该列被设为分组列（行内没有对应单元格），则只给整行打上“已保存”标记。
   * - ajax（可选）: 该页面的 AJAX 直连元数据。仅当存在此字段时才启用档位 2。
   *     - approvalField: 审批字段在 Caspio 行数据中的字段名（不含 InlineEdit 前缀）。
   *     - editableFields: 该 DataPage 内联编辑表单中所有可编辑字段的字段名集合。
   *         提交 UpdateRow 时必须回传全部可编辑字段（只改审批字段），否则未回传的
   *         字段会被服务器清空，属破坏性风险，务必与页面实际可编辑列保持一致。
   *     - pageId: DataPage 的 PageID（一般为 "2"，仅作缺省，运行时会尝试从页面读取覆盖）。
   */
  const DATAPAGE_CONFIGS = {
    /* 页面一：Catman 审批页（三个审批选项）。
     * 可编辑字段集合来自真实页面内联编辑表单的运行时探测（见控制台“已发现可编辑字段”日志）。
     * 硬编码于此后，页面一从第一条起即可走 AJAX 直连，无需先慢跑一条 UI 采集。 */
    "111d6000ed43124f32b24bd99611": {
      inlineEditField: "InlineEditCatmanApproval",
      approvalLabel: "Catman Approval",
      options: [
        { text: "Approved without KAM", value: "Approved without KAM", className: "cao-btn cao-btn-approve" },
        { text: "Approved with KAM",    value: "Approved with KAM",    className: "cao-btn cao-btn-approve-kam" },
        { text: "Declined",             value: "Declined",             className: "cao-btn cao-btn-decline" }
      ],
      ajax: {
        approvalField: "CatmanApproval",
        editableFields: ["CatmanApproval", "TargetMarket", "LeadSource", "Note", "BusinessLine"],
        pageId: "2"
      }
    },
    /* 页面二：Initial application sorting（Target Market 审批）。
     * 已通过抓包确认可编辑字段集合与 AJAX 协议，开启档位 2 直连。 */
    "111d6000f90d0b783d8f420784b1": {
      inlineEditField: "InlineEditTargetMarket",
      approvalLabel: "Target Market",
      options: [
        { text: "OK (approved)", value: "OK (approved)", className: "cao-btn cao-btn-approve" },
        { text: "Declined",      value: "Declined",      className: "cao-btn cao-btn-decline" }
      ],
      ajax: {
        approvalField: "TargetMarket",
        /* 抓包 UpdateRow 中出现的全部 InlineEdit* 字段（去掉前缀）：
         * InlineEditOrigin / KeyCategory / TargetMarket / DeclineReason / Note */
        editableFields: ["Origin", "KeyCategory", "TargetMarket", "DeclineReason", "Note"],
        pageId: "2"
      }
    }
  };

  /** 未登记的 DataPage 回退使用的配置（页面一）。 */
  const DEFAULT_CONFIG = DATAPAGE_CONFIGS["111d6000ed43124f32b24bd99611"];

  /** 从 URL 中解析 Caspio DataPage 的部署 ID（/dp/<id>）。失败返回 null。 */
  function getDataPageId() {
    return S.dataPageIdFromPath(location.pathname);
  }

  /**
   * 当前页面的“页面键”：标记审批操作归属时使用，与后台用标签页地址算出来的值一致。
   * @returns {string} 永远非空
   */
  function getPageKey() {
    return S.pageKeyFromPath(location.pathname);
  }

  /** 获取当前 DataPage 的审批配置；未登记的页面回退到 DEFAULT_CONFIG。 */
  function getCurrentConfig() {
    const id = getDataPageId();
    return (id && DATAPAGE_CONFIGS[id]) || DEFAULT_CONFIG;
  }

  /**
   * 审批值是否是该 DataPage 的合法选项。
   * @param {Object} cfg - DataPage 配置
   * @param {string} choice - 审批值
   * @returns {boolean}
   */
  function isValidChoice(cfg, choice) {
    return !!(cfg && Array.isArray(cfg.options) && cfg.options.some((o) => o.value === choice));
  }

  CA.config = { DATAPAGE_CONFIGS, DEFAULT_CONFIG, getDataPageId, getPageKey, getCurrentConfig, isValidChoice };

  /**
   * 跨文件共享的可变运行时状态（均只存在于本页面的内存中，页面刷新后重置）。
   *
   * - myTabId：本标签页的 ID，向后台注册后才知道；为 null 时不处理任何操作。
   * - ready：初始化（注册 + 加载 storage 镜像）是否完成。
   * - pendingCount：归属于本页面、尚未处理完的操作数，供状态条与离开确认使用。
   * - expectingReload：UI 引擎在可能触发整页刷新的 Update 点击前、或用户点 “Reload page” 时置为 true，
   *   避免 beforeunload 的离开确认拦截扩展自己发起的刷新。
   * - ajaxCtx：AJAX 引擎的页面上下文缓存。undefined=尚未提取，null=不可用（只走 UI），object=可用。
   *   每轮队列清空后重置为 undefined，下次有新操作时重新提取，以防用户在 Caspio 页面翻页/检索后令牌变化。
   */
  CA.state = {
    myTabId: null,
    ready: false,
    pendingCount: 0,
    expectingReload: false,
    ajaxCtx: undefined
  };
})(globalThis.CaspioAssistant = globalThis.CaspioAssistant || {}, globalThis.CaspioShared);
