import { expect, it } from "vitest";
import { imageTurnStart, mapImages, requestImages } from "../src/media.js";
import { emergencyCompactForOverflow, pruneHistoryImages } from "../src/router/topology.js";
import type { GenAIContent, GenAIPart, SanitizerAuditEvent } from "../src/types.js";

const user = (...parts: GenAIPart[]): GenAIContent => ({role: "user", parts});
const answer = {role: "model", parts: [{text: "answer"}]};
const photo = (name: string): GenAIPart => ({inlineData:{mimeType:"image/png",data:"test",displayName:name}});
const tool = (...parts: GenAIPart[]): GenAIPart => ({functionResponse:{name:"inspect",response:{ok:true}, parts}});
const current = ["a","b","c","d","e"].map(photo);

it("does not drop images just submitted together, even when rescuing overflow", () => {
  const input = {contents:[user(photo("old")),answer,user(...current)]};
  const audits: SanitizerAuditEvent[] = [];
  const result = pruneHistoryImages(input, 2, audits);
  expect(requestImages(result)).toEqual(current);
  expect(audits).toMatchObject([{rule:"history_images_pruned",count:1}]);
  expect(emergencyCompactForOverflow(input, []).body.contents?.at(-1)).toEqual(input.contents[2]);
  expect(requestImages(input)).toHaveLength(6);
  expect(pruneHistoryImages(input, 0, [])).toBe(input);
});

it("keeps parallel tool results and the adjacent question together without crossing the assistant boundary", () => {
  const turns = [user(photo("old")),answer,user(tool(...current.slice(0,2))),user(tool(...current.slice(2))),user({text:"compare"})];
  expect(imageTurnStart(turns)).toBe(2);
  expect(imageTurnStart(turns,4)).toBe(2);
  expect(imageTurnStart([...turns,answer,user({text:"next"})])).toBe(6);
  expect(requestImages(pruneHistoryImages({contents:turns}, 1, []))).toEqual(current);
  const split = [user({text:"before"}), ...current.map(p => user(p)), user({text:"read all"})];
  expect(imageTurnStart(split)).toBe(1);
  expect(requestImages(pruneHistoryImages({contents:split}, 1, []))).toEqual(current);
  expect(imageTurnStart([user(photo("only")),user({text:"read"})])).toBe(0);
  expect(imageTurnStart([user({text:"old"},photo("old")),user({text:"new"})])).toBe(1);
});

it("rewrites only exact local media references when removing the named attachment", () => {
  const response = { output:[{ $ref:"gone" },{ $ref:"stay" },{ $ref:"external" },{ $ref:"gone",value:9 }] };
  const parts = [photo("gone"),photo("stay")];
  const turn = user({functionResponse:{ name:"inspect",response,parts }});
  const mapped = mapImages(turn, p => p === parts[0] ? {text:"not available"} : p);
  expect(mapped.parts[0]?.functionResponse?.response).toEqual({output:[
    "not available",{$ref:"stay"},{$ref:"external"},{$ref:"gone",value:9},
  ]});
  expect(response.output[0]).toEqual({$ref:"gone"});
  expect(mapImages(turn,p=>p).parts[0]?.functionResponse?.response).toBe(response);
});
