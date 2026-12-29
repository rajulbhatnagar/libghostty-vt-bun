import library from "../../prebuilds/linux-arm64-musl/libghostty-vt.so" with { type: "file" };
import helper from "../../prebuilds/linux-arm64-musl/libghostty-vt-helper.so" with { type: "file" };
export { helper, library };
