// 电视品牌安装策略：TCL 等固件会拦截 adb install，需要提前改为 U 盘安装或系统设置步骤。
// 这里只做纯判断与文案生成，不碰 adb/网络，便于在 info、install 和前端复用。
import type { TvAppDefinition, TvAppReleaseInfo, TvAppVariant, TvDeviceProfile } from "./tv-apps";

export type TvBrandId =
  | "tcl"
  | "skyworth"
  | "xiaomi"
  | "hisense"
  | "oppo"
  | "sony"
  | "samsung"
  | "lg"
  | "huawei"
  | "generic";

export type TvInstallMethod = "usb" | "settings" | "unsupported";

/** 面板上可替代 U 盘/ADB 的安装方式。当前只有 TCL 多屏互动推送。 */
export interface TvInstallFallback {
  method: "multiscreen";
  label: string;
  description: string;
}

/** 面板直接展示的安装指引。 */
export interface TvInstallGuide {
  brandId: TvBrandId;
  brand: string;
  method: TvInstallMethod;
  title: string;
  summary: string;
  steps: string[];
  notes: string[];
  /** 没有 U 盘时可用的兜底按钮；不传或 null 表示没有。 */
  fallback?: TvInstallFallback | null;
}

export interface TvInstallPolicy {
  brandId: TvBrandId;
  brand: string;
  /** false 时安装器不会执行 adb install，而是显示 guide。 */
  adbInstallAllowed: boolean;
  guide: TvInstallGuide | null;
  /** 不阻断安装、但值得提前告诉用户的品牌注意事项。 */
  tip: string | null;
}

interface BrandIdentity {
  id: TvBrandId;
  name: string;
}

const BRAND_NAMES: Record<TvBrandId, string> = {
  tcl: "TCL / 雷鸟",
  skyworth: "创维 / 酷开",
  xiaomi: "小米 / Redmi",
  hisense: "海信",
  oppo: "OPPO",
  sony: "索尼",
  samsung: "三星",
  lg: "LG",
  huawei: "华为",
  generic: "未知品牌",
};

function matches(text: string, pattern: RegExp): boolean {
  return pattern.test(text);
}

/** 从 ro.product.brand / manufacturer / model / device 综合识别品牌（大小写不敏感）。 */
export function identifyTvBrand(profile: TvDeviceProfile | null): BrandIdentity {
  const text = [profile?.brand, profile?.manufacturer, profile?.model, profile?.device]
    .filter((value): value is string => Boolean(value?.trim()))
    .join(" ")
    .toLowerCase();
  if (!text) return { id: "generic", name: BRAND_NAMES.generic };
  if (matches(text, /tcl|雷鸟|ffalcon/)) return { id: "tcl", name: BRAND_NAMES.tcl };
  if (matches(text, /skyworth|创维|coocaa|酷开/)) return { id: "skyworth", name: BRAND_NAMES.skyworth };
  if (matches(text, /xiaomi|redmi|小米|mitv|mi tv/)) return { id: "xiaomi", name: BRAND_NAMES.xiaomi };
  if (matches(text, /hisense|vidaa|海信/)) return { id: "hisense", name: BRAND_NAMES.hisense };
  if (matches(text, /\boppo\b/)) return { id: "oppo", name: BRAND_NAMES.oppo };
  if (matches(text, /sony|bravia|索尼/)) return { id: "sony", name: BRAND_NAMES.sony };
  if (matches(text, /samsung|三星/)) return { id: "samsung", name: BRAND_NAMES.samsung };
  if (matches(text, /\blg\b|lg electronics|lg tv/)) return { id: "lg", name: BRAND_NAMES.lg };
  if (matches(text, /huawei|harmony|鸿蒙|华为/)) return { id: "huawei", name: BRAND_NAMES.huawei };
  return { id: "generic", name: BRAND_NAMES.generic };
}

interface TvInstallGuideOptions {
  variant?: TvAppVariant;
  release?: Pick<TvAppReleaseInfo, "apkName"> | null;
}

function variantOf(app: TvAppDefinition, variant?: TvAppVariant): TvAppVariant | undefined {
  return variant ?? app.variants.find((item) => item.id === app.defaultVariant) ?? app.variants[0];
}

function assetNameOf(app: TvAppDefinition, variant?: TvAppVariant): string {
  return variantOf(app, variant)?.assetName ?? app.name + ".apk";
}

function assetDisplayName(app: TvAppDefinition, options?: TvInstallGuideOptions): string {
  // 有真实发布信息时用实际资产名（例如 hongguo-tv-0.2.182.apk）；
  // 只有静态目录时保留占位符，不能把 {version} 直接删成 hongguo-tv-.apk。
  const actual = options?.release?.apkName?.trim();
  if (actual) return actual;
  const name = assetNameOf(app, options?.variant);
  return name.replace(/\{version\}/g, "<版本号>").replace(/--+/g, "-");
}

function createUsbGuide(
  brandId: TvBrandId,
  brand: string,
  app: TvAppDefinition,
  reason: string,
  options?: TvInstallGuideOptions,
): TvInstallGuide {
  const asset = assetDisplayName(app, options);
  const isLauncher = app.installKind === "launcher";
  const steps = [
    "从 " + app.homepage + " 的发布页下载 " + asset + "，有 checksums.txt 时先核对 SHA-256。",
    "把 " + asset + " 复制到 FAT32 格式的 U 盘根目录（不要改扩展名，也不要使用调试版 APK）。",
    "U 盘插到电视 USB 口，打开电视自带的「媒体中心 / 文件管理」，找到 " + asset + "。",
    "按提示允许未知来源安装：设置 → 系统 → 安全 → 允许未知来源安装（不同固件菜单名可能略有差异），然后完成安装。",
    isLauncher
      ? "安装完成后按 Home 键，在系统弹窗里把默认桌面设为 " + app.name + "。"
      : "安装完成后在电视应用列表里打开 " + app.name + "。",
  ];
  const notes = [
    reason + "。这不是安装包损坏或签名问题，本面板已跳过 ADB 安装。",
    brandId === "tcl"
      ? "没有 U 盘时，可直接用「多屏互动推送」把 APK 推到电视安装，不需要在电视上打开文件管理器。"
      : "如果电视上有「多屏互动 / 应用推送」，也可以用它把 APK 推到电视安装；入口和菜单名因固件而异。",
  ];
  if (isLauncher) {
    notes.push(
      "Aerial 标准版声明了桌面（MAIN + HOME），TCL 等固件会拦截；请改用 Aerial 官方 guard 版 APK（见 https://github.com/wukongdaily/aerial-tv）。",
    );
  } else if (app.id === "casthub") {
    notes.push("CastHub TV 是普通应用，不接管桌面；安装后按屏幕上的 ws:// 地址和 8 位配对码连接电脑。");
  } else if (app.source === "catalog") {
    notes.push(
      "该应用来自自定义目录源（" +
        app.homepage +
        "），不是 CastHub 官方发布；请先确认目录来源可信，并核对 SHA-256 后再安装。",
    );
  }
  return {
    brandId,
    brand,
    method: "usb",
    title: brand + " 电视请用 U 盘安装 " + app.name,
    summary:
      brand +
      " 电视固件拒绝 ADB 安装，请按 U 盘步骤安装" +
      (brandId === "tcl" ? "；没有 U 盘时可用多屏互动推送。" : "。"),
    steps,
    notes,
    fallback:
      brandId === "tcl"
        ? {
            method: "multiscreen",
            label: "没有 U 盘？用多屏互动推送",
            description: "通过 TCL 电视自带的「多屏互动」把 APK 推送到电视安装，无需 U 盘。",
          }
        : null,
  };
}

function createSkyworthGuide(app: TvAppDefinition, variant?: TvAppVariant): TvInstallGuide {
  const packageName = variantOf(app, variant)?.packageName ?? "";
  return {
    brandId: "skyworth",
    brand: BRAND_NAMES.skyworth,
    method: "settings",
    title: "创维 / 酷开电视安装被拦截时的处理",
    summary: "创维部分固件会以 INSTALL_FAILED_USER_RESTRICTED 拦截安装，可临时关闭 ADB 安装校验后重试。",
    steps: [
      "先记录原值：adb shell settings get global verifier_verify_adb_installs。",
      "临时关闭校验：adb shell settings put global verifier_verify_adb_installs 0。",
      "回到本面板重新点安装；装好后恢复原值：adb shell settings put global verifier_verify_adb_installs <原值>。",
      "如果原值是 null，用 adb shell settings delete global verifier_verify_adb_installs 恢复。",
      "以上是社区验证方法；如果仍失败，请改用 U 盘 + 电视文件管理器安装。",
    ],
    notes: [
      "这只影响 ADB 安装校验，不改电视的未知来源设置；装完请务必恢复原值。",
      packageName ? "当前应用包名：" + packageName + "。" : "",
    ].filter(Boolean),
  };
}

/** 安装前策略：TCL 直接给 U 盘指引；其他品牌返回提示，但不阻断 ADB。 */
export function resolveTvInstallPolicy(
  profile: TvDeviceProfile | null,
  app: TvAppDefinition,
  options?: TvInstallGuideOptions,
): TvInstallPolicy {
  const identity = identifyTvBrand(profile);
  if (identity.id === "tcl") {
    return {
      brandId: identity.id,
      brand: identity.name,
      adbInstallAllowed: false,
      guide: createUsbGuide(
        identity.id,
        identity.name,
        app,
        "TCL / 雷鸟固件会拒绝所有 adb install / pm install",
        options,
      ),
      tip: null,
    };
  }
  let tip: string | null = null;
  switch (identity.id) {
    case "skyworth":
      tip =
        "创维 / 酷开部分固件会报 INSTALL_FAILED_USER_RESTRICTED；可先尝试临时设置 verifier_verify_adb_installs 0，装完恢复。";
      break;
    case "xiaomi":
      tip = "小米 / Redmi 电视请在 设置 → 账号与安全 打开「ADB 调试」和「安装未知来源的应用」。";
      break;
    case "hisense":
      tip =
        "海信 Android TV 可直接 ADB 安装；如果是 VIDAA 系统（非 Android），无法安装 Android APK，请改用 DLNA 投屏。";
      break;
    case "oppo":
      tip = "OPPO 电视如报 INSTALL_FAILED_DUPLICATE_PERMISSION，请改用电视文件管理器安装 APK。";
      break;
    case "samsung":
    case "lg":
    case "huawei":
      tip = "三星 Tizen / LG webOS / 华为鸿蒙电视不是 Android 系统，无法安装 Android APK；请改用 DLNA 投屏。";
      break;
    default:
      break;
  }
  return { brandId: identity.id, brand: identity.name, adbInstallAllowed: true, guide: null, tip };
}

/** 安装失败后，根据 adb 输出补一份品牌相关的替代方案。 */
export function installFailureGuide(
  output: string,
  policy: TvInstallPolicy,
  app: TvAppDefinition,
  options?: TvInstallGuideOptions,
): TvInstallGuide | null {
  const text = output.toLowerCase();
  if (text.includes("install_failed_verification_failure")) {
    return createUsbGuide(
      policy.brandId,
      policy.brand,
      app,
      "电视固件拒绝了 ADB 安装（INSTALL_FAILED_VERIFICATION_FAILURE）",
      options,
    );
  }
  if (text.includes("install_failed_user_restricted") && policy.brandId === "skyworth") {
    return createSkyworthGuide(app, options?.variant);
  }
  return null;
}
