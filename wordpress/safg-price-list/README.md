# SAFG Price List (WordPress plugin)

Shows live SAFG prices from NetSuite on any WordPress page. Prices come from the price feed on
the SAFG DigitalOcean app (`/api/prices`), which reads the NetSuite mirror. Only the public Base
price is served.

## Install

1. Zip the `safg-price-list` folder (or use the zip Tim sends) and upload it in
   **Plugins > Add New > Upload Plugin**, then activate it.
2. Go to **Settings > SAFG Price List**, paste the feed key from Tim, and save.
   The feed URL is filled in already.
3. Use **Check the feed** on the same page to see a few prices come back.

## Shortcodes

One table per section. Items are NetSuite internal IDs and show in the order you list them:

```
[safg_price_list title="Asian Greens" items="5667,5668,5658,5641,5859"]
[safg_price_list title="Herbs" items="5691,5601,5632,5695"]
```

Options: `unit="no"` hides the unit column, `date="no"` hides the "Prices as of" line.

If you build the rows yourself, print just one price:

```
[safg_price id="5691"]              -> $5.50
[safg_price id="5691" show="unit"]  -> $5.50 / LB
[safg_price id="5691" show="name"]  -> Cilantro - LB
```

All the price tags on one page share one call to the feed.

## How it behaves

- Prices refresh every 15 minutes (change it in settings).
- If the feed can't be reached, the page keeps the last prices it got.
- An ID that's inactive or doesn't exist is left off the page. Logged-in editors see an HTML
  comment naming it (view source).
- While the DigitalOcean app isn't connected to the live mirror, the feed serves sample data:
  real Base prices for about 220 produce items from Dec 15, 2026. "Check the feed" says so.
