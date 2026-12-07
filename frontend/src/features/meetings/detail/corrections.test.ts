import { expect, test } from "vitest";
import { transcriptRead } from "@/shared/testing/fixtures";
import { type Correction, corrections, mergeCorrections } from "./corrections";

const segment = (id: string, text: string) => ({
  id,
  speaker_id: null,
  start_seconds: 0,
  end_seconds: 1,
  text,
});

const BASE = transcriptRead({
  segments: [
    segment("one", "We could run the summaries on Olama, next to Kuber Netis."),
    segment("two", "Olama runs on the github runner"),
    segment("three", "Compile it with C plus plus, then test it in C sharp."),
  ],
});

const correct = (...segments: [string, string][]) =>
  corrections(BASE, {
    base_revision_id: "revision",
    segments: segments.map(([id, text]) => ({ id, text })),
  });

test("a replaced word is offered as heard and corrected, without its punctuation", () => {
  // Act
  const found = correct(["one", "We could run the summaries on Ollama, next to Kuber Netis."]);

  // Assert
  expect(found).toEqual([{ segmentId: "one", heard: "Olama", corrected: "Ollama" }]);
});

test("neighbouring replaced words are offered as one correction", () => {
  // Act
  const found = correct(["one", "We could run the summaries on Olama, next to Kubernetes."]);

  // Assert
  expect(found).toEqual([{ segmentId: "one", heard: "Kuber Netis", corrected: "Kubernetes" }]);
});

test("symbols that belong to a corrected term are kept", () => {
  // Act
  const found = correct(["three", "Compile it with C++, then test it in C#."]);

  // Assert
  expect(found).toEqual([
    { segmentId: "three", heard: "C plus plus", corrected: "C++" },
    { segmentId: "three", heard: "C sharp", corrected: "C#" },
  ]);
});

test("closing punctuation inside a long corrected term is kept, in linear time", {
  timeout: 1_000,
}, () => {
  // Arrange
  const term = `Ollama${")".repeat(200_000)}x`;

  // Act
  const found = correct(["two", `${term} runs on the github runner`]);

  // Assert
  expect(found).toEqual([{ segmentId: "two", heard: "Olama", corrected: term }]);
});

test("a change of case is a correction", () => {
  // Act
  const found = correct(["two", "Olama runs on the GitHub runner"]);

  // Assert
  expect(found).toEqual([{ segmentId: "two", heard: "github", corrected: "GitHub" }]);
});

test.for([
  ["a change of punctuation only", "We could run the summaries on Olama; next to Kuber Netis!"],
  ["an inserted word", "We could run all the summaries on Olama, next to Kuber Netis."],
  ["a deleted word", "We could run summaries on Olama, next to Kuber Netis."],
  ["a rewrite of more than three words", "We could run the summaries on a local model instead."],
] as const)("%s is no correction", ([, text]) => {
  // Act
  const found = correct(["one", text]);

  // Assert
  expect(found).toEqual([]);
});

test("the same correction in two segments is offered once", () => {
  // Act
  const found = correct(
    ["one", "We could run the summaries on Ollama, next to Kuber Netis."],
    ["two", "Ollama runs on the github runner"],
  );

  // Assert
  expect(found).toEqual([{ segmentId: "one", heard: "Olama", corrected: "Ollama" }]);
});

const longSegment = (last: string) => `${"word ".repeat(65_535)}${last}`;

const correctOne = (before: string, after: string) =>
  corrections(transcriptRead({ segments: [segment("long", before)] }), {
    base_revision_id: "revision",
    segments: [{ id: "long", text: after }],
  });

test("a correction at the end of a very long segment is offered", () => {
  // Act
  const found = correctOne(longSegment("Olama"), longSegment("Ollama"));

  // Assert
  expect(found).toEqual([{ segmentId: "long", heard: "Olama", corrected: "Ollama" }]);
});

test("a rewrite of a very long segment is offered nothing", () => {
  // Act
  const found = correctOne(longSegment("Olama"), "other ".repeat(65_536));

  // Assert
  expect(found).toEqual([]);
});

const pair = (segmentId: string, heard: string, corrected: string): Correction => ({
  segmentId,
  heard,
  corrected,
});

test("a second correction of the same occurrence becomes one from the words first heard", () => {
  // Act
  const merged = mergeCorrections(
    [pair("one", "Olama", "Ollamma")],
    [pair("one", "Ollamma", "Ollama")],
  );

  // Assert
  expect(merged).toEqual([pair("one", "Olama", "Ollama")]);
});

test("the same words corrected in another segment stay a separate correction", () => {
  // Act
  const merged = mergeCorrections(
    [pair("one", "Olama", "Ollamma")],
    [pair("two", "Ollamma", "Ollama")],
  );

  // Assert
  expect(merged).toEqual([pair("one", "Olama", "Ollamma"), pair("two", "Ollamma", "Ollama")]);
});

test("correcting an occurrence back to what was heard drops its correction", () => {
  // Act
  const merged = mergeCorrections(
    [pair("one", "Olama", "Ollama")],
    [pair("one", "Ollama", "Olama")],
  );

  // Assert
  expect(merged).toEqual([]);
});

test("a newer correction of the same heard words replaces the waiting one", () => {
  // Act
  const merged = mergeCorrections(
    [pair("one", "Olama", "Ollama")],
    [pair("two", "olama", "OLLAMA")],
  );

  // Assert
  expect(merged).toEqual([pair("two", "olama", "OLLAMA")]);
});
