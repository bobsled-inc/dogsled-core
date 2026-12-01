# Entity graph workflow diagrams

This page shows the entity graph identity pipeline as diagrams: its phases, the tables
that each step writes, and the review paths. It also lists the commands to run the
pipeline on the demo project in this repository.

## Pipeline overview

The following diagram shows the three execution phases, the commands that start them,
and how review decisions feed back into clustering. Serving outputs use the stable
`entity_id`, and `component_id` records the shape of the current connected component.

```mermaid
flowchart TD
    subgraph SRC["Source Systems  (2 – N tables)"]
        sa[(Source A)]
        sb[(Source B)]
        sn[(...Source N)]
    end

    subgraph PH1["Phase 1 — RESOLVE       dogsled entity-graph resolve run"]
        std["Standardize"]
        blk["Block"]
        scr["Score"]
        thr["Threshold Route"]
        std --> blk --> scr --> thr
    end

    subgraph PH2["Phase 2 — CLUSTER       dogsled entity-graph resolve cluster"]
        rev{Review}
        cmp["Connected Components\ncurrent graph topology"]
        sid["Stable Entity IDs\nappend events + rebuild snapshots"]
        xwk["Crosswalk"]
        rev --> cmp --> sid --> xwk
    end

    subgraph RPATH["Review Paths"]
        hr["Human Review\nexport CSV → decide → apply"]
        ag["Agent Review\nbatch LLM → apply or propose"]
    end

    subgraph PH3["Phase 3 — PROFILE       dogsled entity-graph resolve profile"]
        prf["Entity Profile\n+ Trust Score\n+ Activation Projections"]
        srv["Survivorship\n→ Golden Record"]
    end

    SRC --> std
    thr -->|"entity__review_queue"| RPATH
    thr -.->|"auto-merge edges\nscore >= auto_merge"| cmp
    RPATH -->|"entity__review_decisions"| rev
    xwk --> prf
    xwk --> srv
    prf --> OUT[/"Downstream  BI · CRM · Marketing"/]
    srv --> OUT
```

Source tables flow through three phases:

1. **Resolve.** Dogsled standardizes, blocks, scores, and routes candidate pairs. Pairs
   whose score reaches `auto_merge` become merge edges. Pairs in the review band go to
   the review queue.
1. **Review and cluster.** People or an agent decide the queued pairs. Clustering
   combines the auto-merge edges and the `merge` decisions into connected components,
   assigns stable entity IDs, and writes the crosswalk and golden record tables.
1. **Profile.** Dogsled builds entity profiles, trust scores, and activation
   projections. A survivorship spec can refine how each golden-record attribute is
   chosen.

### Run the pipeline on the demo project

The demo project in `workspace/entity-graph-demo` resolves an example `company` entity
from four seeded source tables into a local DuckDB file. Its `runner.duckdb.js` module
creates the database on first use. Run the following commands from that directory:

```bash
# Load the seed tables into DuckDB
dogsled model seed load --runner ./runner.duckdb.js --dialect duckdb

# Phase 1 — standardize → block → score → threshold
dogsled entity-graph resolve run company --runner ./runner.duckdb.js --without-survivorship

# Phase 2 — export the review queue, fill in decisions, re-import, then cluster
dogsled entity-graph review export company --format csv --template --runner ./runner.duckdb.js --output company_review.csv
# edit company_review.csv: set `decision` column to merge | not_match | defer
dogsled entity-graph review apply --entity company --input company_review.csv --runner ./runner.duckdb.js
dogsled entity-graph resolve cluster company --runner ./runner.duckdb.js

# Phase 3 — build entity profiles and record survivorship decisions
dogsled entity-graph resolve profile company --runner ./runner.duckdb.js
dogsled entity-graph survivorship run company --runner ./runner.duckdb.js
```

Because the demo project has a survivorship spec, `resolve run` also clusters,
profiles, and runs survivorship unless you pass `--without-survivorship`. The flag stops
the run after threshold routing, so that you can review pairs first. Without
`--runner`, `review export` and `review apply` only write SQL; `--template` adds the
editable `decision` column.

In this sequence, `resolve cluster` builds the golden record tables from the spec's
profile attributes, and `survivorship run` records its choices in
`__survivorship_audit`. To rebuild the golden record tables with the survivorship rules
after review, run `resolve run company --runner ./runner.duckdb.js` without
`--without-survivorship`.

The demo writes its tables to the `entity_graph_demo` schema. To spot-check them, run
the following queries:

```sql
-- How many standardized records per source?
SELECT _source_system, COUNT(*) FROM entity_graph_demo.company__standardized GROUP BY 1;

-- Distribution of match types from scoring
SELECT match_type, COUNT(*) FROM entity_graph_demo.company__pair_scores GROUP BY 1;

-- Review queue: top candidates by score
SELECT pair_id, composite_score, recommended_action, field_diffs
FROM entity_graph_demo.company__review_queue
ORDER BY composite_score DESC LIMIT 20;

-- Entity size distribution
SELECT entity_id, COUNT(*) AS members
FROM entity_graph_demo.company__clusters
GROUP BY 1 ORDER BY 2 DESC LIMIT 10;

-- Golden record for a specific entity
SELECT attribute_name, attribute_value, source_system
FROM entity_graph_demo.company__golden_record
WHERE entity_id = '<entity_id>';
```

## Resolve phase

The following diagram shows the resolve steps and the table that each step writes. Each
step reads the previous step's table, and scoring also reads `__standardized` for field
values.

```mermaid
flowchart TB
    src["Source Tables\nUNION ALL"] --> std

    std["1 · Standardize\nNormalize per-field\nlowercase · trim · digits_only\nstrip_legal_suffixes · strip_protocol\nAdd record_id + source_ref"]

    std --> t_std[("entity__standardized\nrecord_id · source_ref\nstandardized_* fields\n_source_system\n_standardized_at")]

    t_std --> blk

    blk["2 · Block\nCompute key per rule\nOR across all rules\nPairs sharing any key → candidate\nCap at candidate_limit"]

    blk --> t_cand[("entity__candidate_pairs\nrecord_a_id · record_b_id\nsource_a · source_b\nblocking_rules JSON")]

    t_cand --> scr
    t_std --> scr

    scr["3 · Score\nDeterministic rules first:\n  if conditions fire → auto_merge or flag_for_review\nOtherwise weighted fuzzy:\n  jaro_winkler · exact · soundex\n  numeric_distance · date_proximity\nComposite = sum of score x weight"]

    scr --> t_scores[("entity__pair_scores\npair_id · composite_score\nmatch_type · rule_name\nfield_scores JSON · blocking_rules")]

    t_scores --> thr

    thr["4 · Threshold Route\nscore >= auto_merge  → auto-merge edge\nscore >= review      → review_queue\nbelow review         → no merge\nAdds recommended_action heuristic"]

    thr -->|"auto-merge edges\nto Phase 2 clustering"| clus_out(["Phase 2 Cluster"])
    thr --> t_queue[("entity__review_queue\npair_id · composite_score\nthreshold_band · field_diffs\nrecommended_action")]
```

The resolve phase runs the following steps:

1. **Standardize** cleans each field and writes `__standardized`.
1. **Block** pairs records that share a blocking key and writes `__candidate_pairs`.
1. **Score** applies deterministic rules first, then weighted comparisons, and writes
   `__pair_scores`.
1. **Threshold route** sends pairs that reach `auto_merge` to clustering and pairs
   from `review` up to `auto_merge` to `__review_queue`. Pairs that score lower than
   `review` don't merge. Pairs that a `flag_for_review` rule matches always go to the
   queue.

## Review and cluster phase

The following diagram shows how review decisions and auto-merge edges become clusters.
Review is optional: people, the agent judge, or both can handle the queued pairs.
Clustering then maps each connected component to a stable `entity_id` before it
rebuilds the serving tables.

```mermaid
flowchart TD
    t_scores_in[("entity__pair_scores\nauto-merge pairs")]
    t_queue_in[("entity__review_queue\nreview-band pairs")]

    subgraph HR["Human Review"]
        hexp["dogsled entity-graph review export\n--format csv"]
        hdec["Reviewer decides\nmerge · not_match · defer"]
        happ["dogsled entity-graph review apply\n--input review.csv"]
        hexp --> hdec --> happ
    end

    subgraph AR["Agent Review"]
        abatch["Query review_queue\nbatch context fields"]
        allm["Invoke the model judge"]
        aconf{"confidence\n>= auto_apply_threshold?"}
        aauto["Auto-apply decision"]
        aesc["Propose for human review"]
        abatch --> allm --> aconf
        aconf -->|Yes| aauto
        aconf -->|No| aesc
    end

    t_decisions[("entity__review_decisions\ndecision_source  agent / human\ndecision  merge / not_match\nconfidence · status\n(append-only log)")]

    clu["Connected Components\nUnion-Find on all merge edges:\n1. Auto-merge pairs from __pair_scores\n2. merge decisions from __review_decisions\ncomponent_id = MIN(record_id) in current component"]

    sid["Stable Entity ID Assignment\nAppend entity ID events\nOldest ID wins on merge\nAnchor ID preserved on split\nAliases track merged IDs"]

    t_clusters[("entity__clusters\nentity_id · cluster_id · component_id\nrecord_id · source_ref · source_system\nconfidence_score · clustered_at")]

    xwk["Crosswalk\nMap every source record to stable entity_id\nEasy join surface for downstream consumers"]

    t_xwk[("entity__crosswalks\nrecord_id · source_ref\nsource_pk_json\nentity_id · cluster_id · component_id\nconfidence_score · matched_at")]

    t_queue_in --> HR & AR
    HR & AR --> t_decisions
    t_decisions -->|"merge decisions"| clu
    t_scores_in -->|"auto-merge pairs"| clu
    clu --> sid --> t_clusters --> xwk --> t_xwk
    t_xwk --> PH3(["Phase 3 Profile"])
```

Human reviewers export the queue, decide each pair, and apply the file. The agent
judge decides pairs in batches: decisions that reach `auto_apply_threshold` apply
directly, and the rest wait for a person to confirm them. Both paths append to
`__review_decisions`. Clustering joins the auto-merge pairs and the `merge` decisions
into connected components, assigns stable IDs, and writes `__clusters` and
`__crosswalks`.

## Profile and survivorship phase

The following diagram shows the tables that profiling and survivorship write. Both read
the crosswalk and standardized data and don't depend on each other, so you can run them
in either order.

```mermaid
flowchart TD
    inputs[("entity__crosswalks\nentity__standardized\nentity__clusters\nstable entity_id")]

    subgraph EP["Entity Profile"]
        ep_op["Aggregate attributes per cluster\nRespect source precedence order\nSelect display_name from preferred source\nBuild profile_attrs JSON blob"]
        ep_t[("entity__entity_profile\nentity_id · cluster_id\ncanonical_name · display_name\nprofile_attrs JSON\nconfidence · source_diversity\nfreshness_age_seconds · profile_coverage")]
        ep_op --> ep_t
    end

    subgraph EQ["Trust Score"]
        eq_op["Identity confidence  (cluster assignment strength)\nFreshness score     (time-decay from observed_at)\nSource diversity    (distinct sources / configured cap)\nAttribute coverage  (populated fields / expected fields)\nComposite entity_trust_score → trusted / monitor / review / blocked tier"]
        eq_t[("entity__entity_quality\nidentity_confidence · freshness_score\nsource_diversity_score\nprofile_attribute_coverage\nentity_trust_score · trust_tier\nscored_at")]
        eq_op --> eq_t
    end

    subgraph ACT["Activation Projections"]
        act_op["Flatten profile_attrs JSON\nJoin with identity maps\nKeep entities that pass the trust gate\nOne table per activation definition"]
        act_t[("entity__NAME__projection_VERSION\nidentity map ID column\ndownstream-ready columns")]
        act_op --> act_t
    end

    subgraph SRV["Survivorship"]
        srv_op["Per attribute, apply strategy:\nsource_priority  → prefer source order\nrecency          → most recently updated\nmost_common      → majority vote\nmost_complete    → longest non-null value\nvalue_priority   → prefer value ranking\npinned_value     → force constant"]
        gld_t[("entity__golden_record + entity__golden\nrebuilt with these rules\nwhen resolve run runs survivorship")]
        audit_t[("entity__survivorship_audit\nattribute_name · chosen_value\nsource_system · strategy\ndecided_at  (append-only)")]
        srv_op --> gld_t
        srv_op --> audit_t
    end

    inputs --> EP & EQ & ACT & SRV
    ep_t & eq_t & act_t & gld_t --> DS[/"Downstream  BI · CRM · Marketing"/]
```

`resolve profile` writes the entity profile, the trust scores, and one projection table
for each activation definition. Each trust score combines identity confidence,
freshness, source diversity, and attribute coverage into a `trusted`, `monitor`,
`review`, or `blocked` tier.

`resolve cluster` builds `__golden_record` and `__golden` from the spec's profile
attributes, preferring inputs in the order that the spec lists them. When `resolve run`
runs a colocated survivorship spec, it rebuilds those tables with the spec's
per-attribute rules. `survivorship run` appends each rule's choice to
`__survivorship_audit`.
