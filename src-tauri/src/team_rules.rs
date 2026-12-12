//! Team guard rails the app enforces on hosts in a team's vaults. The server stores them but
//! can't enforce them: host data is end-to-end encrypted.

use crate::db::LocalDb;

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct TeamRules {
    pub keys_only: bool,
    pub require_jump_host: bool,
    pub block_export: bool,
    /// One list per restricting team row; a destination must match every one. Empty: no limit.
    pub forward_lists: Vec<Vec<String>>,
}

impl TeamRules {
    /// The rules for a vault, combined over every signed-in account that has its team cached.
    pub fn for_vault(db: &LocalDb, vault_id: &str) -> Result<Self, String> {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT tr.keys_only, tr.require_jump_host, tr.block_export, tr.restrict_forwards, tr.forward_allow_list
                 FROM team_vaults tv JOIN team_records tr ON tr.id = tv.team_id WHERE tv.vault_id = ?1",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([vault_id], |row| {
                Ok((
                    row.get::<_, bool>(0)?,
                    row.get::<_, bool>(1)?,
                    row.get::<_, bool>(2)?,
                    row.get::<_, bool>(3)?,
                    row.get::<_, String>(4)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut rules = Self::default();
        for row in rows {
            let (keys_only, require_jump_host, block_export, restrict, list) =
                row.map_err(|e| e.to_string())?;
            rules.keys_only |= keys_only;
            rules.require_jump_host |= require_jump_host;
            rules.block_export |= block_export;
            if restrict {
                rules.forward_lists.push(
                    list.lines()
                        .filter(|l| !l.is_empty())
                        .map(String::from)
                        .collect(),
                );
            }
        }
        Ok(rules)
    }

    /// The rules for a saved host's vault; none for a host that doesn't exist.
    pub fn for_host(db: &LocalDb, host_id: &str) -> Result<Self, String> {
        match crate::db::get_sync_row(db, crate::db::Table::Hosts, host_id)? {
            Some(row) => Self::for_vault(db, &row.vault_id),
            None => Ok(Self::default()),
        }
    }

    pub fn allows_forward(&self, host: &str, port: u16) -> bool {
        self.forward_lists
            .iter()
            .all(|list| list.iter().any(|rule| rule_matches(rule, host, port)))
    }
}

fn rule_matches(rule: &str, host: &str, port: u16) -> bool {
    let Some((rule_host, rule_port)) = rule.rsplit_once(':') else {
        return false;
    };
    if rule_port != "*" && rule_port.parse::<u16>().ok() != Some(port) {
        return false;
    }
    if rule_host == "*" {
        return true;
    }
    let bare = |h: &str| {
        h.trim_start_matches('[')
            .trim_end_matches(']')
            .to_ascii_lowercase()
    };
    let (rule_host, host) = (bare(rule_host), bare(host));
    match (
        rule_host.parse::<std::net::IpAddr>(),
        host.parse::<std::net::IpAddr>(),
    ) {
        (Ok(a), Ok(b)) => a == b,
        _ => rule_host == host,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{apply_team_sync_page, open, store_team_vault_meta};

    const TEAM: &str = "73ca4a95-574e-4174-a255-e45169ca7494";
    const VAULT: &str = "5b0f3c1e-2d4a-4c6b-9e8f-7a6b5c4d3e2f";
    const ALICE: &str = "d31e18e3-613b-4656-a085-4688c40b7890";
    const BOB: &str = "8e7b3d3a-9f6d-4a52-a7d1-e7088f48da68";

    fn sync(db: &LocalDb, account: &str, extra: &str) {
        let snapshot = serde_json::from_str::<crate::team_sync::TeamSnapshot>(&format!(
            r#"{{"teams":[{{"id":"{TEAM}","owner_id":"{ALICE}","name":"Alpha","created_at":"2026-10-04T00:00:00Z","updated_at":"2026-10-04T00:00:00Z"{extra}}}]}}"#
        ))
        .unwrap();
        let session = crate::crypto::KeySession::new();
        apply_team_sync_page(db, account, &snapshot, &[], &session, None, false).unwrap();
    }

    fn list(entries: &[&str]) -> TeamRules {
        TeamRules {
            forward_lists: vec![entries.iter().map(|e| e.to_string()).collect()],
            ..Default::default()
        }
    }

    #[test]
    fn rules_come_from_the_vaults_team() {
        let db = open(":memory:").unwrap();
        store_team_vault_meta(&db, VAULT, TEAM, 1, "ready").unwrap();
        assert_eq!(
            TeamRules::for_vault(&db, VAULT).unwrap(),
            TeamRules::default()
        );
        sync(
            &db,
            ALICE,
            r#","keys_only":true,"require_jump_host":true,"block_export":true,"restrict_forwards":true,"forward_allow_list":["db:5432"]"#,
        );
        let team = crate::db::list_teams(&db, ALICE).unwrap().remove(0);
        assert!(
            team.keys_only && team.require_jump_host && team.block_export && team.restrict_forwards
        );
        assert_eq!(team.forward_allow_list, "db:5432");
        assert_eq!(
            TeamRules::for_vault(&db, VAULT).unwrap(),
            TeamRules {
                keys_only: true,
                require_jump_host: true,
                block_export: true,
                forward_lists: vec![vec!["db:5432".into()]],
            }
        );
        // A personal vault, or one whose team isn't cached, has no rules.
        assert_eq!(
            TeamRules::for_vault(&db, "personal").unwrap(),
            TeamRules::default()
        );
    }

    #[test]
    fn restricting_with_no_list_allows_no_forwards() {
        let db = open(":memory:").unwrap();
        store_team_vault_meta(&db, VAULT, TEAM, 1, "ready").unwrap();
        sync(&db, ALICE, r#","restrict_forwards":true"#);
        let rules = TeamRules::for_vault(&db, VAULT).unwrap();
        assert_eq!(rules.forward_lists, vec![Vec::<String>::new()]);
        assert!(!rules.allows_forward("db", 5432));
    }

    #[test]
    fn several_accounts_take_the_strictest() {
        let db = open(":memory:").unwrap();
        store_team_vault_meta(&db, VAULT, TEAM, 1, "ready").unwrap();
        sync(
            &db,
            ALICE,
            r#","restrict_forwards":true,"forward_allow_list":["db:5432","cache:6379"]"#,
        );
        sync(
            &db,
            BOB,
            r#","keys_only":true,"restrict_forwards":true,"forward_allow_list":["db:5432"]"#,
        );
        let rules = TeamRules::for_vault(&db, VAULT).unwrap();
        assert!(rules.keys_only && !rules.block_export);
        assert!(rules.allows_forward("db", 5432));
        assert!(!rules.allows_forward("cache", 6379));
    }

    #[test]
    fn forward_matching() {
        assert!(TeamRules::default().allows_forward("anything", 1));
        let rules = list(&[
            "db.internal:5432",
            "10.0.0.7:*",
            "*:443",
            "[2001:db8::1]:22",
        ]);
        assert!(rules.allows_forward("DB.Internal", 5432));
        assert!(!rules.allows_forward("db.internal", 5433));
        assert!(!rules.allows_forward("db", 5432));
        assert!(rules.allows_forward("10.0.0.7", 8080));
        assert!(rules.allows_forward("example.com", 443));
        assert!(rules.allows_forward("2001:db8:0::1", 22));
        assert!(rules.allows_forward("[2001:db8::1]", 22));
        assert!(!rules.allows_forward("2001:db8::2", 22));
        assert!(list(&["*:*"]).allows_forward("x", 9));
    }
}
