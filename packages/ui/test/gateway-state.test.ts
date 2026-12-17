import { expect, it } from "vitest";
import type { Takeover } from "../src/api/client";
import { gatewayHost, gatewayLabel } from "../src/gateway-state";

const state: Takeover = {status:"unmanaged",configPath:"config.json",configExists:true,
  bridgeUrl:"http://127.0.0.1:18765",ccSwitchDetected:false,backups:[]};

it("distinguishes an active third party from a disabled configuration and hides path credentials",()=>{
  const external = {...state,gatewayEnabled:true,currentGatewayUrl:"https://name:pass@api.example/path/token?q=secret"};
  expect(gatewayLabel(external,"zh")).toBe("第三方网关");
  expect(gatewayHost(external)).toBe("api.example");
  expect(gatewayLabel({...external,gatewayEnabled:false},"zh")).toBe("Antigravity 官方直连");
});
it("never reports missing, invalid or drifted files as official",()=>{
  expect(gatewayLabel({...state,status:"missing"},"zh")).toBe("尚未配置");
  expect(gatewayLabel({...state,status:"external_drift"},"zh")).toBe("外部配置已变更");
  expect(gatewayLabel({...state,configInvalid:true},"zh")).toBe("配置文件损坏");
});
