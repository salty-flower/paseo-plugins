import type { PluginClientContext } from "@getpaseo/plugin/client";
import { contributePermissionRouterUi } from "./client/status-ui";

export default function contribute(client: PluginClientContext) {
  return contributePermissionRouterUi(client);
}
