// The `./gui-experimental` bundle's entry (built by script/build-gui.ts): declarations, window setup, main setup.
import { Plugin } from "@opencode/plugin/gui"
import definition from "./index"
import main from "./main"
import setup from "./renderer"

export default Plugin.define({ ...definition, setup, main })
