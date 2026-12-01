from datetime import date, timedelta

import numpy as np
from fastapi.testclient import TestClient

from app import model
from app.main import app

TODAY = date(2026, 11, 26)


def d(offset: int) -> date:
    return TODAY + timedelta(days=offset)


def test_learns_each_buyers_lateness_and_counts_unpaid_overdue():
    history = [model.History("fast", d(-100 + k), d(-98 + k)) for k in range(5)] + \
              [model.History("slow", d(-100 + k), d(-70 + k)) for k in range(5)] + \
              [model.History("stuck", d(-80), None)]
    delays = model.observed_delays(history, TODAY)
    assert np.median(delays["fast"]) == 2
    assert np.median(delays["slow"]) == 30
    assert delays["stuck"][0] == 80 + model.UNPAID_CENSOR_EXTRA


def test_no_gap_when_cash_covers_everything():
    out = model.forecast(TODAY, 1_000_000, 60, 50_000,
                         receivables=[model.Item("r1", "fast", 100_000, d(20))],
                         payables=[model.Item("p1", "sup", 200_000, d(10))],
                         history=[model.History("fast", d(-60), d(-58))] * 4, recurring=[])
    assert out["gaps"] == []
    assert out["daily"][-1]["p50"] == 900_000


def test_detects_gap_and_proposes_receivables_to_factor():
    out = model.forecast(
        TODAY, opening_balance=150_000, horizon_days=90, min_buffer=50_000,
        receivables=[model.Item("big", "slow", 430_000, d(40)), model.Item("small", "slow", 80_000, d(30))],
        payables=[model.Item("p1", "sup", 250_000, d(5))],
        history=[model.History("slow", d(-200 + 30 * k), d(-180 + 30 * k)) for k in range(5)],
        recurring=[model.Recurring("Salaries", 180_000, 25)],
    )
    assert out["gaps"], "a gap should be found: payables and salaries land before the slow buyer pays"
    gap = out["gaps"][0]
    assert gap["start"] == d(5).isoformat()
    assert gap["shortfall"] > 0
    assert 0 < gap["probability"] <= 1
    ids = [c["receivable_id"] for c in out["financing_candidates"]]
    assert ids[0] == "big"            # largest receivable first


def test_scheduled_inflows_land_on_their_date_with_no_delay():
    base = dict(as_of=TODAY, opening_balance=0, horizon_days=30, min_buffer=50_000,
                receivables=[], payables=[model.Item("p1", "sup", 100_000, d(10))], history=[], recurring=[])
    without = model.forecast(**base)
    assert without["gaps"]
    out = model.forecast(**base, scheduled_inflows=[model.Item("payout", "TADFUQ", 200_000, d(0))])
    assert out["daily"][0]["p10"] == 200_000
    assert out["gaps"] == []


def test_overdue_receivable_is_not_counted_as_cash_today():
    out = model.forecast(TODAY, 100_000, 60, 0,
                         receivables=[model.Item("late", "fast", 70_000, d(-80))], payables=[],
                         history=[model.History("fast", d(-200 + k), d(-198 + k)) for k in range(5)], recurring=[])
    assert out["daily"][0]["p90"] == 100_000
    assert out["daily"][model.UNPAID_CENSOR_EXTRA]["p50"] == 170_000


def test_results_are_reproducible():
    args = dict(as_of=TODAY, opening_balance=0, horizon_days=30, min_buffer=0,
                receivables=[model.Item("r", "new-buyer", 10_000, d(10))], payables=[], history=[], recurring=[])
    assert model.forecast(**args) == model.forecast(**args)


def test_api_endpoint():
    client = TestClient(app)
    assert client.get("/health").json()["status"] == "ok"
    res = client.post("/forecast", json={
        "as_of": TODAY.isoformat(), "opening_balance": 100000, "horizon_days": 30, "min_buffer": 20000,
        "receivables": [{"id": "r1", "counterparty": "300000001", "amount": 50000, "due_date": d(10).isoformat()}],
        "payables": [{"id": "p1", "counterparty": "400000001", "amount": 120000, "due_date": d(3).isoformat()}],
        "history": [], "recurring_outflows": [],
    })
    assert res.status_code == 200
    body = res.json()
    assert len(body["daily"]) == 31
    assert body["gaps"][0]["start"] == d(3).isoformat()
    assert res.json()["model_version"] == model.MODEL_VERSION
