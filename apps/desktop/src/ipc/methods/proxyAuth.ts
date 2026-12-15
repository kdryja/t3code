import {
  DesktopProxyAuthSessionInputSchema,
  DesktopProxyAuthSessionResultSchema,
  DesktopProxyClientCertInfoSchema,
  DesktopProxyCookieStatusSchema,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopProxyAuth from "../../app/DesktopProxyAuth.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const getProxyClientCertInfo = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PROXY_AUTH_GET_CLIENT_CERT_INFO_CHANNEL,
  payload: Schema.Void,
  result: DesktopProxyClientCertInfoSchema,
  handler: Effect.fn("desktop.ipc.proxyAuth.getClientCertInfo")(function* () {
    const proxyAuth = yield* DesktopProxyAuth.DesktopProxyAuth;
    return yield* proxyAuth.getClientCertInfo;
  }),
});

export const resetProxyClientCertSelection = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PROXY_AUTH_RESET_CLIENT_CERT_CHANNEL,
  payload: Schema.Void,
  result: DesktopProxyClientCertInfoSchema,
  handler: Effect.fn("desktop.ipc.proxyAuth.resetClientCertSelection")(function* () {
    const proxyAuth = yield* DesktopProxyAuth.DesktopProxyAuth;
    return yield* proxyAuth.resetClientCertSelection;
  }),
});

export const getProxyCookieStatus = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PROXY_AUTH_GET_COOKIE_STATUS_CHANNEL,
  payload: Schema.String,
  result: DesktopProxyCookieStatusSchema,
  handler: Effect.fn("desktop.ipc.proxyAuth.getCookieStatus")(function* (url) {
    const proxyAuth = yield* DesktopProxyAuth.DesktopProxyAuth;
    return yield* proxyAuth.getCookieStatus(url);
  }),
});

export const clearProxyCookies = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PROXY_AUTH_CLEAR_COOKIES_CHANNEL,
  payload: Schema.NullOr(Schema.String),
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.proxyAuth.clearProxyCookies")(function* (url) {
    const proxyAuth = yield* DesktopProxyAuth.DesktopProxyAuth;
    return yield* proxyAuth.clearProxyCookies(url);
  }),
});

export const openProxyAuthSession = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PROXY_AUTH_OPEN_SESSION_CHANNEL,
  payload: DesktopProxyAuthSessionInputSchema,
  result: DesktopProxyAuthSessionResultSchema,
  handler: Effect.fn("desktop.ipc.proxyAuth.openAuthSession")(function* (input) {
    const proxyAuth = yield* DesktopProxyAuth.DesktopProxyAuth;
    return yield* proxyAuth.openAuthSession(input);
  }),
});
