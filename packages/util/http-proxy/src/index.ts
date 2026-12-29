/**
 * Applies the launch environment's proxy policy process-wide through the undici dispatcher. Callers with
 * custom transports or child processes can resolve the same policy explicitly.
 * @see [Writing a new outbound call](../README.md#writing-a-new-outbound-call)
 * @module @deepseek-ai/dsh-http-proxy
 */

export {
  installLocalOnlyFromEnvironment,
  installLocalOnlyGuard,
  isDestinationAllowed,
  isLocalOnlyEnabled,
  isLocalPathAllowed,
  isLocalPathWithBaseAllowed,
  isLocalPipePath,
  isLoopbackAddress,
  isUrlDestinationAllowed,
  LocalOnlyEgressError,
  localOnlyHostResolverRules,
  localOnlyProxyBypassRules,
  parseAllowHostEntries,
  resolveLocalOnlyPolicy,
  resolveProcessLocalOnlyPolicy,
  type AllowHostEntry,
  type LocalOnlyPolicy,
} from './egress-guard.ts'
export { HttpProxyError, type EnvLookup, type ProxyPolicy } from './policy.ts'
export {
  clearedProxyEnv,
  createRouteDispatcher,
  installProxyFromEnvironment,
  proxyEnvironmentForChild,
  proxyRouteFor,
  type DispatcherOptions,
  type ProxyRoute,
} from './install.ts'
