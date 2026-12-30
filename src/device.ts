// What a terminal says it is, when a program asks (DA1, DA2, and DA3).
import { checkInteger, GhosttyError } from "./error.ts";
import * as c from "./generated.ts";

type Named<P extends string> = { readonly [K in keyof typeof c.DA as K extends `${P}${infer Rest}` ? Rest : never]: (typeof c.DA)[K] };

/** The part of the generated table whose names start with `prefix`, without it. */
const part = <P extends string>(prefix: P): Named<P> =>
  Object.fromEntries(Object.entries(c.DA).filter(([name]) => name.startsWith(prefix)).map(([name, number]) => [name.slice(prefix.length), number])) as Named<P>;

/** For `primary.conformanceLevel`. */
export const ConformanceLevel = part("CONFORMANCE_");
/** For `primary.features`. */
export const DeviceAttributeFeature = part("FEATURE_");
/** For `secondary.deviceType`. */
export const DeviceType = part("DEVICE_TYPE_");

export interface DeviceAttributes {
  readonly primary: {
    /** The model to be compatible with, such as `ConformanceLevel.VT220`. */
    readonly conformanceLevel: number;
    /** What it can do, such as `DeviceAttributeFeature.ANSI_COLOR`. Up to 64. */
    readonly features: readonly number[];
  };
  readonly secondary: {
    readonly deviceType: number;
    readonly firmwareVersion: number;
    /** 0 if left out, as for every real terminal of today. */
    readonly romCartridge?: number;
  };
  /** 0 if left out. */
  readonly tertiary?: { readonly unitId: number };
}

const MOST_FEATURES = (c.DeviceAttributesPrimary.num_features - c.DeviceAttributesPrimary.features) >> 1;

/** Writes a GhosttyDeviceAttributes. */
export function writeDeviceAttributes(view: DataView, attributes: DeviceAttributes): void {
  if (typeof attributes !== "object" || typeof attributes.primary !== "object" || typeof attributes.secondary !== "object" || !Array.isArray(attributes.primary.features)) {
    throw new GhosttyError("InvalidValue", "onDeviceAttributes must return { primary: { conformanceLevel, features }, secondary: { deviceType, firmwareVersion } } or null");
  }
  const { primary, secondary, tertiary } = attributes, features = [...primary.features];
  if (features.length > Math.min(64, MOST_FEATURES)) throw new GhosttyError("InvalidValue", "there can be at most 64 features");
  const short = (at: number, value: number, name: string): void => view.setUint16(at, checkInteger(value, 0, 0xffff, name), true);
  const first = c.DeviceAttributes.primary, second = c.DeviceAttributes.secondary;
  short(first + c.DeviceAttributesPrimary.conformance_level, primary.conformanceLevel, "conformanceLevel");
  features.forEach((feature, i) => short(first + c.DeviceAttributesPrimary.features + i * 2, feature, "a feature"));
  view.setBigUint64(first + c.DeviceAttributesPrimary.num_features, BigInt(features.length), true);
  short(second + c.DeviceAttributesSecondary.device_type, secondary.deviceType, "deviceType");
  short(second + c.DeviceAttributesSecondary.firmware_version, secondary.firmwareVersion, "firmwareVersion");
  short(second + c.DeviceAttributesSecondary.rom_cartridge, secondary.romCartridge ?? 0, "romCartridge");
  view.setUint32(c.DeviceAttributes.tertiary + c.DeviceAttributesTertiary.unit_id, checkInteger(tertiary?.unitId ?? 0, 0, 0xffffffff, "unitId"), true);
}
