import library from "../../prebuilds/linux-x64-musl/libghostty-vt.so" with { type: "file" };
import helper from "../../prebuilds/linux-x64-musl/libghostty-vt-helper.so" with { type: "file" };
export { helper, library };
