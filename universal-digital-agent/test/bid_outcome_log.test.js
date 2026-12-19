"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const MarketplacePipeline = require("../src/core/marketplacePipeline");

function pipelineWith(bidStatus) {
  const recorded = [];
  const agent = {
    economics: {
      events: [{ type: "task_completed", connector: "tokuAgency", taskId: "toku-bid-job1", timestamp: Date.now() }],
      record: (e) => recorded.push(e),
    },
    connectors: {
      status: () => "CONNECTED",
      get: () => ({
        getProfile: async () => ({ agent: { id: "me", name: "Me" } }),
        getJobBids: async () => [{ id: "b1", bidder: { id: "me" }, status: bidStatus }],
      }),
    },
    callConnector: async (_n, _op, _perm, fn) => fn(),
  };
  return { pipeline: new MarketplacePipeline(agent), recorded };
}

test("a toku bid that leaves PENDING is logged as a bid_status event; PENDING is not", async () => {
  const a = pipelineWith("rejected");
  await a.pipeline.trackTokuBids();
  assert.deepEqual(a.recorded.map((e) => [e.type, e.bidStatus, e.taskId]), [["bid_status", "REJECTED", "toku-bid-job1"]]);

  const b = pipelineWith("pending");
  await b.pipeline.trackTokuBids();
  assert.equal(b.recorded.length, 0);
});
