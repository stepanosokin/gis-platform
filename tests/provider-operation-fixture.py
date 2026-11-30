
# Appended to the fixture image's pygeoapi Flask application.
@APP.get('/collections/<collection_id>/mcp-reads/summary')
def mcp_fixture_summary(collection_id):
    from os import environ
    from flask import request

    return {
        'collection': collection_id,
        'sample_size': int(request.args.get('limit', 1)),
        'adapter': environ['GIS_TEST_ADAPTER_LABEL'],
    }
