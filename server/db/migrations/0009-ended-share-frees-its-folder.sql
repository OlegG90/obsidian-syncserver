-- A share that is over does not hold the folder it was about.
--
-- The row of an ended share stays until the collector takes it (D-44), and it named its folder with
-- a foreign key that refused the folder's removal. So the folder could be moved to the trash and
-- never leave it: emptying the trash failed whole on that one row, a reset of the vault failed, and
-- so did every pass of the collector. The folder's removal clears the name instead, and the CHECK
-- keeps that to shares that are over.

ALTER TABLE shares ALTER COLUMN subtree_node_id DROP NOT NULL;

ALTER TABLE shares ADD CONSTRAINT live_share_names_its_folder
    CHECK (state IN ('cancelled', 'ended') OR subtree_node_id IS NOT NULL);

ALTER TABLE shares DROP CONSTRAINT shares_initiator_vault_id_subtree_node_id_fkey;
ALTER TABLE shares ADD CONSTRAINT shares_initiator_vault_id_subtree_node_id_fkey
    FOREIGN KEY (initiator_vault_id, subtree_node_id) REFERENCES nodes (vault_id, id)
    ON DELETE SET NULL (subtree_node_id);

-- A cancelled share is over as much as an ended one; its folder could not be deleted at all.
CREATE OR REPLACE FUNCTION nodes_reject_delete_of_share_root() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL
       AND EXISTS (SELECT 1 FROM shares s
                    WHERE s.initiator_vault_id = NEW.vault_id
                      AND s.subtree_node_id = NEW.id
                      AND s.state NOT IN ('cancelled', 'ended')) THEN
        RAISE EXCEPTION 'node % is the root of a live share; end it first', NEW.id
            USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
END;
$$;
