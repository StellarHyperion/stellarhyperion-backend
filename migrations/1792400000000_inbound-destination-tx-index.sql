CREATE INDEX inbound_delivery_by_destination_tx
  ON inbound_delivery (destination_chain, destination_tx);
