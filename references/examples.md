# Worked examples

Every command below runs verbatim, in order, against one store. Lines
annotated with an exit code intentionally fail with that code.

## 1. Specific product capture

```sh
wants item add "Sony WH-1000XM5 headphones" --kind specific --model WH-1000XM5 --variant black
wants item show "Sony WH-1000XM5 headphones"
```

## 2. Gift with recipient and firm-max budget

```sh
wants list create Gifts
wants item add "birthday present for Alex" --list Gifts --recipient Alex --budget-amount 70 --budget-currency GBP --budget-kind firm_max
```

## 3. Open-ended need with requirements

```sh
wants item add "compact espresso machine" --category kitchen --must "fits under the cupboard" --prefer "stainless steel" --avoid pods
```

## 4. Review outstanding wants and shortlist

```sh
wants item edit "Sony WH-1000XM5 headphones" --shortlist
wants item list
wants item list --shortlisted
```

## 5. Record a purchase made elsewhere

```sh
wants item purchase "Sony WH-1000XM5 headphones" --price 249 --currency GBP --where "local market"
wants item show "Sony WH-1000XM5 headphones"
```

## 6. Ambiguity, then recovery by exact title

```sh
wants item add "blue travel mug"
wants item add "red travel mug"
wants item archive "travel mug" # exits: 4
wants item archive "blue travel mug"
```

## 7. Export, then import into a fresh store

```sh
wants export --out shopping-export.json
wants --db fresh-store.sqlite3 import shopping-export.json
wants --db fresh-store.sqlite3 item list
```
