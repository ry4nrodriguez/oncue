import { describe, expect, it } from "vitest";
import {
  parseDeleteSecretResponse,
  parseListSecretsResponse,
  parseSaveSecretResponse,
} from "./secrets";

const SUMMARY = {
  secretId: "dsc_1",
  name: "DATABASE_URL",
  status: "active",
  updatedAt: "2026-09-21T00:00:00.000Z",
};

describe("parseListSecretsResponse", () => {
  it("reads the names", () => {
    expect(parseListSecretsResponse(200, { secrets: [SUMMARY] })).toEqual({
      kind: "listed",
      secrets: [SUMMARY],
    });
    expect(parseListSecretsResponse(200, { secrets: [] })).toEqual({ kind: "listed", secrets: [] });
  });

  it("drops a field the contract has no place for, so a value could never ride along", () => {
    const result = parseListSecretsResponse(200, {
      secrets: [{ ...SUMMARY, value: "fake-leaked-value" }],
    });
    expect(JSON.stringify(result)).not.toContain("fake-leaked-value");
  });

  it.each([401, 403])("reads %i as denied", (status) => {
    expect(parseListSecretsResponse(status, null)).toEqual({ kind: "denied" });
  });

  it.each([
    [500, null],
    [200, null],
    [200, { secrets: "no" }],
    [200, { secrets: [null] }],
    [200, { secrets: [{ ...SUMMARY, status: "leaked" }] }],
    [200, { secrets: [{ ...SUMMARY, secretId: 1 }] }],
    [200, { secrets: [{ ...SUMMARY, name: 1 }] }],
    [200, { secrets: [{ ...SUMMARY, updatedAt: 1 }] }],
  ])("reads %i %j as unreachable", (status, body) => {
    expect(parseListSecretsResponse(status, body)).toEqual({ kind: "unreachable" });
  });
});

describe("parseSaveSecretResponse", () => {
  it("reads a save, a refusal with its reason, a missing repository, and a denial", () => {
    expect(parseSaveSecretResponse(200, { secret: { ...SUMMARY, status: "unreadable" } })).toEqual({
      kind: "saved",
      secret: { ...SUMMARY, status: "unreadable" },
    });
    expect(parseSaveSecretResponse(400, { reason: "name_reserved" })).toEqual({
      kind: "invalid",
      reason: "name_reserved",
    });
    expect(parseSaveSecretResponse(404, null)).toEqual({ kind: "not_found" });
    expect(parseSaveSecretResponse(401, null)).toEqual({ kind: "denied" });
  });

  it.each([
    [400, null],
    [400, { reason: 7 }],
    [200, null],
    [200, { secret: null }],
    [503, null],
  ])("reads %i %j as unreachable", (status, body) => {
    expect(parseSaveSecretResponse(status, body)).toEqual({ kind: "unreachable" });
  });
});

describe("parseDeleteSecretResponse", () => {
  it("reads each status", () => {
    expect(parseDeleteSecretResponse(200)).toEqual({ kind: "deleted" });
    expect(parseDeleteSecretResponse(404)).toEqual({ kind: "not_found" });
    expect(parseDeleteSecretResponse(403)).toEqual({ kind: "denied" });
    expect(parseDeleteSecretResponse(500)).toEqual({ kind: "unreachable" });
  });
});
