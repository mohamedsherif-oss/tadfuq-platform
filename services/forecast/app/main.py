"""Tadfuq cash-flow forecasting service (FastAPI).

Runs inside Egypt alongside the API: it receives SME invoice data, so it falls
under FRA Decree 139 and the data protection law like every other component.
It keeps no data of its own; every request carries what it needs.
"""

from datetime import date

from fastapi import FastAPI
from pydantic import BaseModel, Field

from . import model

app = FastAPI(title="Tadfuq forecast", version=model.MODEL_VERSION)


class ItemIn(BaseModel):
    id: str
    counterparty: str
    amount: float = Field(ge=0)
    due_date: date


class HistoryIn(BaseModel):
    counterparty: str
    due_date: date
    paid_date: date | None = None


class RecurringIn(BaseModel):
    name: str
    amount: float = Field(gt=0)
    day_of_month: int = Field(ge=1, le=28)


class ForecastIn(BaseModel):
    as_of: date
    opening_balance: float
    horizon_days: int = Field(default=90, ge=7, le=180)
    min_buffer: float = Field(default=0, ge=0)
    receivables: list[ItemIn] = []
    payables: list[ItemIn] = []
    scheduled_inflows: list[ItemIn] = []   # known dates, no buyer delay (e.g. factoring payouts)
    history: list[HistoryIn] = []
    recurring_outflows: list[RecurringIn] = []


@app.get("/health")
def health() -> dict:
    return {"status": "ok", "model": model.MODEL_VERSION}


@app.post("/forecast")
def run_forecast(body: ForecastIn) -> dict:
    return model.forecast(
        as_of=body.as_of,
        opening_balance=body.opening_balance,
        horizon_days=body.horizon_days,
        min_buffer=body.min_buffer,
        receivables=[model.Item(**i.model_dump()) for i in body.receivables],
        payables=[model.Item(**i.model_dump()) for i in body.payables],
        history=[model.History(**h.model_dump()) for h in body.history],
        recurring=[model.Recurring(**r.model_dump()) for r in body.recurring_outflows],
        scheduled_inflows=[model.Item(**i.model_dump()) for i in body.scheduled_inflows],
    )
