-- Phase 5b follow-up: growing wait for deliveries refused again and again by an open
-- circuit breaker (drill (d) measured 165,689 short re-runs in a 5-minute outage).
--
-- deliveries.breaker_deferrals: how many times in a row this delivery was refused by a
-- breaker without the provider being called. Each refusal doubles its next wait (capped).
-- Reset to 0 whenever the provider is actually called (sent, retry, or dead).
ALTER TABLE deliveries
  ADD COLUMN breaker_deferrals integer NOT NULL DEFAULT 0 CHECK (breaker_deferrals >= 0);
