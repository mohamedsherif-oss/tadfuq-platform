#!/usr/bin/env bash
# One-time Fineract set-up for Tadfuq: enables EGP, creates the two flat
# disbursement charges (discount, service fee) and the two loan products
# (factoring, supplier finance: 0% interest, one repayment). Prints the ids to
# put in .env. Run against a fresh Fineract:  FINERACT=http://localhost:8443 ./setup.sh
# Not yet run against a live Fineract from this repo: check each response.
set -euo pipefail
F=${FINERACT:-http://localhost:8443}/fineract-provider/api/v1
AUTH=${FINERACT_AUTH:-mifos:password}
TENANT=${FINERACT_TENANT:-default}
call() { curl -sS -u "$AUTH" -H "Fineract-Platform-TenantId: $TENANT" -H 'Content-Type: application/json' "$@"; }

call -X PUT "$F/currencies" -d '{"currencies":["EGP"]}' >/dev/null

charge() {
  call -X POST "$F/charges" -d "{\"name\":\"$1\",\"currencyCode\":\"EGP\",\"chargeAppliesTo\":1,\"chargeTimeType\":1,
    \"chargeCalculationType\":1,\"chargePaymentMode\":0,\"amount\":0,\"active\":true,\"penalty\":false,\"locale\":\"en\"}" | jq -r .resourceId
}
DISCOUNT=$(charge "Tadfuq discount")
FEE=$(charge "Tadfuq service fee")

product() {
  call -X POST "$F/loanproducts" -d "{\"name\":\"$1\",\"shortName\":\"$2\",\"currencyCode\":\"EGP\",\"digitsAfterDecimal\":2,\"inMultiplesOf\":0,
    \"principal\":100000,\"minPrincipal\":1000,\"maxPrincipal\":100000000,\"numberOfRepayments\":1,\"repaymentEvery\":30,\"repaymentFrequencyType\":0,
    \"interestRatePerPeriod\":0,\"interestRateFrequencyType\":3,\"amortizationType\":1,\"interestType\":1,\"interestCalculationPeriodType\":1,
    \"transactionProcessingStrategyCode\":\"mifos-standard-strategy\",\"daysInYearType\":365,\"daysInMonthType\":1,
    \"isInterestRecalculationEnabled\":false,\"accountingRule\":1,\"loanScheduleType\":\"CUMULATIVE\",
    \"charges\":[{\"id\":$DISCOUNT},{\"id\":$FEE}],\"locale\":\"en\",\"dateFormat\":\"yyyy-MM-dd\"}" | jq -r .resourceId
}
FACTORING=$(product "Tadfuq invoice factoring" "TFAC")
SUPPLIER=$(product "Tadfuq supplier finance" "TSUP")

cat <<OUT
FINERACT_DISCOUNT_CHARGE_ID=$DISCOUNT
FINERACT_FEE_CHARGE_ID=$FEE
FINERACT_FACTORING_PRODUCT_ID=$FACTORING
FINERACT_SUPPLIER_FINANCE_PRODUCT_ID=$SUPPLIER
OUT
